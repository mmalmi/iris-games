//! Tiered P2P upload bandwidth policy, peer classification (LAN / friend / other),
//! activity-aware throttling, and zero-timer rolling upload telemetry.
use fips_core::{FipsEndpoint, PeerIdentity};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

/// Stranger baseline upload cap when idle in Store/Library (384 KiB/s).
pub const IDLE_OTHER_BYTES_PER_SEC: usize = 384 * 1024;
/// Friend WAN cap on mobile/Android when idle (4 MiB/s).
pub const MOBILE_IDLE_FRIEND_BYTES_PER_SEC: usize = 4 * 1024 * 1024;
/// Soft LAN upload cap during an active solo game (16 MiB/s).
pub const SOLO_LAN_BYTES_PER_SEC: usize = 16 * 1024 * 1024;
/// Soft friend WAN upload cap during an active solo game (1 MiB/s).
pub const SOLO_FRIEND_BYTES_PER_SEC: usize = 1024 * 1024;
/// Soft LAN upload cap during active multiplayer / voice (4 MiB/s).
pub const MULTIPLAYER_LAN_BYTES_PER_SEC: usize = 4 * 1024 * 1024;
/// Hosted-release seeding cap for WAN friends during an active match (1 MiB/s).
pub const HOSTED_MULTIPLAYER_FRIEND_BYTES_PER_SEC: usize = 1024 * 1024;
/// Hosted-release seeding cap for WAN strangers when idle/waiting (2 MiB/s).
pub const HOSTED_IDLE_OTHER_BYTES_PER_SEC: usize = 2 * 1024 * 1024;
/// Hosted-release seeding cap for WAN strangers during an active match (384 KiB/s).
pub const HOSTED_MULTIPLAYER_OTHER_BYTES_PER_SEC: usize = 384 * 1024;

/// Rolling upload rate threshold above which the UI surfaces an active sharing indicator.
pub const HIGH_BANDWIDTH_BYTES_PER_SEC: u64 = 1024 * 1024;
const HIGH_BANDWIDTH_HOLDOFF: Duration = Duration::from_millis(1500);
const WINDOW_BUCKET_MS: u64 = 250;
const WINDOW_BUCKETS: usize = 8; // 2.0 s rolling window
const PEER_CACHE_TTL: Duration = Duration::from_secs(2);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
#[repr(usize)]
pub enum PeerClass {
    LocalOrLan = 0,
    Friend = 1,
    Other = 2,
}

impl PeerClass {
    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::LocalOrLan => "LAN",
            Self::Friend => "Friends",
            Self::Other => "Peers",
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ActivityMode {
    Idle,
    SoloGame,
    Multiplayer,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum SharePurpose {
    /// Background store / cache sharing.
    Background,
    /// Seeding the currently hosted public game release so guests can join.
    HostedRelease,
}

static ACTIVE_GAMES: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_MULTIPLAYER: AtomicUsize = AtomicUsize::new(0);
static SHARING_PAUSED: AtomicBool = AtomicBool::new(false);
static FRIEND_PEERS: LazyLock<RwLock<HashSet<[u8; 32]>>> =
    LazyLock::new(|| RwLock::new(HashSet::new()));

/// RAII guard marking a foreground/open game active for soft upload throttling.
pub struct ActiveGameGuard(bool);

impl ActiveGameGuard {
    pub fn enter() -> Self {
        ACTIVE_GAMES.fetch_add(1, Ordering::Relaxed);
        Self(true)
    }
}

impl Drop for ActiveGameGuard {
    fn drop(&mut self) {
        if self.0 {
            self.0 = false;
            let _ = ACTIVE_GAMES.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                Some(n.saturating_sub(1))
            });
        }
    }
}

/// Lock-free RAII slot marking whether a session has active remote multiplayer peers.
#[derive(Default)]
pub struct ActiveMultiplayerSlot(AtomicBool);

impl ActiveMultiplayerSlot {
    pub fn set_active(&self, active: bool) {
        if active {
            if !self.0.swap(true, Ordering::Relaxed) {
                ACTIVE_MULTIPLAYER.fetch_add(1, Ordering::Relaxed);
            }
        } else if self.0.swap(false, Ordering::Relaxed) {
            let _ = ACTIVE_MULTIPLAYER.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                Some(n.saturating_sub(1))
            });
        }
    }
}

impl Drop for ActiveMultiplayerSlot {
    fn drop(&mut self) {
        self.set_active(false);
    }
}

pub fn current_activity_mode() -> ActivityMode {
    if ACTIVE_MULTIPLAYER.load(Ordering::Relaxed) > 0 {
        ActivityMode::Multiplayer
    } else if ACTIVE_GAMES.load(Ordering::Relaxed) > 0 {
        ActivityMode::SoloGame
    } else {
        ActivityMode::Idle
    }
}

pub fn is_sharing_paused() -> bool {
    SHARING_PAUSED.load(Ordering::Relaxed)
}

pub fn set_sharing_paused(paused: bool) {
    SHARING_PAUSED.store(paused, Ordering::Relaxed);
}

pub fn toggle_sharing_paused() -> bool {
    let next = !SHARING_PAUSED.load(Ordering::Relaxed);
    SHARING_PAUSED.store(next, Ordering::Relaxed);
    next
}

/// Replace the set of verified friend FIPS x-only public keys (intersected with follows).
pub fn set_verified_friend_peers(peers: HashSet<[u8; 32]>) {
    if let Ok(mut guard) = FRIEND_PEERS.write() {
        *guard = peers;
    }
}

pub fn is_verified_friend_peer(peer: PeerIdentity) -> bool {
    FRIEND_PEERS
        .read()
        .is_ok_and(|guard| guard.contains(&peer.pubkey_bytes()))
}

/// Compute the effective upload limit in bytes/sec for a peer class and game state.
///
/// - `None` = unlimited
/// - `Some(0)` = paused / deny serving
/// - `Some(bps)` = rate-limited to `bps` bytes/sec
pub const fn upload_limit_for(
    class: PeerClass,
    mode: ActivityMode,
    purpose: SharePurpose,
    mobile: bool,
    paused: bool,
) -> Option<usize> {
    if paused {
        return Some(0);
    }
    match purpose {
        SharePurpose::Background => match (mode, class) {
            (ActivityMode::Idle, PeerClass::LocalOrLan) => None,
            (ActivityMode::Idle, PeerClass::Friend) => {
                if mobile {
                    Some(MOBILE_IDLE_FRIEND_BYTES_PER_SEC)
                } else {
                    None
                }
            }
            (ActivityMode::Idle, PeerClass::Other) => Some(IDLE_OTHER_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::LocalOrLan) => Some(SOLO_LAN_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::Friend) => Some(SOLO_FRIEND_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::Other) => Some(0),
            (ActivityMode::Multiplayer, PeerClass::LocalOrLan) => {
                Some(MULTIPLAYER_LAN_BYTES_PER_SEC)
            }
            (ActivityMode::Multiplayer, PeerClass::Friend | PeerClass::Other) => Some(0),
        },
        SharePurpose::HostedRelease => match (mode, class) {
            (ActivityMode::Idle, PeerClass::LocalOrLan) => None,
            (ActivityMode::Idle, PeerClass::Friend) => {
                if mobile {
                    Some(MOBILE_IDLE_FRIEND_BYTES_PER_SEC)
                } else {
                    None
                }
            }
            (ActivityMode::Idle, PeerClass::Other) => Some(HOSTED_IDLE_OTHER_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::LocalOrLan) => Some(SOLO_LAN_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::Friend) => Some(SOLO_FRIEND_BYTES_PER_SEC),
            (ActivityMode::SoloGame, PeerClass::Other) => Some(IDLE_OTHER_BYTES_PER_SEC),
            (ActivityMode::Multiplayer, PeerClass::LocalOrLan) => {
                Some(MULTIPLAYER_LAN_BYTES_PER_SEC)
            }
            (ActivityMode::Multiplayer, PeerClass::Friend) => {
                Some(HOSTED_MULTIPLAYER_FRIEND_BYTES_PER_SEC)
            }
            (ActivityMode::Multiplayer, PeerClass::Other) => {
                Some(HOSTED_MULTIPLAYER_OTHER_BYTES_PER_SEC)
            }
        },
    }
}

pub fn current_upload_limit(class: PeerClass, purpose: SharePurpose) -> Option<usize> {
    upload_limit_for(
        class,
        current_activity_mode(),
        purpose,
        cfg!(target_os = "android"),
        is_sharing_paused(),
    )
}

fn is_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 127
        || a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 169 && b == 254)
}

fn is_lan_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_lan_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback() || (seg0 & 0xffc0) == 0xfe80 || (seg0 & 0xfe00) == 0xfc00
}

fn parse_ip_from_transport_addr(raw: &str) -> Option<IpAddr> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = trimmed
        .split_once("://")
        .map_or(trimmed, |(_, rest)| rest)
        .split('/')
        .next()
        .unwrap_or(trimmed);
    if let Ok(sock) = without_scheme.parse::<SocketAddr>() {
        return Some(sock.ip());
    }
    if let Ok(ip) = without_scheme
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
    {
        return Some(ip);
    }
    // Strip IPv6 scope ID like `[fe80::1%en0]:39514` or `fe80::1%en0`.
    let host_part = if let Some(rest) = without_scheme.strip_prefix('[') {
        rest.split(']').next()?
    } else {
        without_scheme.rsplit_once(':').map_or(without_scheme, |(h, p)| {
            if p.chars().all(|c| c.is_ascii_digit()) {
                h
            } else {
                without_scheme
            }
        })
    };
    let clean = host_part.split('%').next()?;
    clean.parse::<IpAddr>().ok()
}

/// Returns true when the underlay FIPS transport is guaranteed local/LAN
/// (same-host, Ethernet L2, loopback, RFC1918, link-local, or IPv6 ULA).
pub fn is_lan_transport(transport_type: Option<&str>, transport_addr: Option<&str>) -> bool {
    if let Some(kind) = transport_type {
        let lower = kind.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "local" | "ethernet" | "lan" | "ble") {
            return true;
        }
        if matches!(lower.as_str(), "websocket" | "wss" | "tor") {
            return false;
        }
    }
    let Some(addr) = transport_addr else {
        return false;
    };
    let Some(ip) = parse_ip_from_transport_addr(addr) else {
        return false;
    };
    match ip {
        IpAddr::V4(v4) => is_lan_ipv4(v4),
        IpAddr::V6(v6) => is_lan_ipv6(v6),
    }
}

/// Classifies connected peers on a FIPS endpoint with a short TTL cache so
/// per-block lookups never hammer the endpoint control channel.
pub struct PeerClassifier {
    endpoint: Weak<FipsEndpoint>,
    cache: tokio::sync::Mutex<PeerCache>,
}

struct PeerCache {
    updated_at: Option<Instant>,
    lan_peers: HashMap<[u8; 32], bool>,
}

impl PeerClassifier {
    pub fn new(endpoint: Weak<FipsEndpoint>) -> Self {
        Self {
            endpoint,
            cache: tokio::sync::Mutex::new(PeerCache {
                updated_at: None,
                lan_peers: HashMap::new(),
            }),
        }
    }

    pub async fn classify(&self, peer: Option<PeerIdentity>) -> PeerClass {
        let Some(peer) = peer else {
            return PeerClass::Other;
        };
        let key = peer.pubkey_bytes();
        if let Some(endpoint) = self.endpoint.upgrade() {
            if endpoint
                .local_instance_advertisements()
                .is_ok_and(|ads| ads.iter().any(|ad| ad.pubkey_bytes() == key))
            {
                return PeerClass::LocalOrLan;
            }
            let mut cache = self.cache.lock().await;
            let stale = cache
                .updated_at
                .is_none_or(|t| t.elapsed() >= PEER_CACHE_TTL);
            if stale || !cache.lan_peers.contains_key(&key) {
                if let Ok(peers) = endpoint.peers().await {
                    cache.lan_peers.clear();
                    for info in peers {
                        if !info.connected {
                            continue;
                        }
                        let lan = is_lan_transport(
                            info.transport_type.as_deref(),
                            info.transport_addr.as_deref(),
                        );
                        cache
                            .lan_peers
                            .entry(info.identity.pubkey_bytes())
                            .and_modify(|prev| *prev |= lan)
                            .or_insert(lan);
                    }
                    cache.updated_at = Some(Instant::now());
                }
            }
            if cache.lan_peers.get(&key).copied().unwrap_or(false) {
                return PeerClass::LocalOrLan;
            }
        }
        if is_verified_friend_peer(peer) {
            return PeerClass::Friend;
        }
        PeerClass::Other
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SharingSnapshot {
    pub total_bps: u64,
    pub lan_bps: u64,
    pub friend_bps: u64,
    pub other_bps: u64,
    pub served_blocks: u64,
    pub served_bytes: u64,
    pub dominant_class: PeerClass,
    pub high_bandwidth: bool,
    pub paused: bool,
    pub mode: ActivityMode,
}

#[derive(Copy, Clone, Default)]
struct Bucket {
    slot: u64,
    bytes: [u64; 3],
}

struct Meter {
    origin: Instant,
    buckets: [Bucket; WINDOW_BUCKETS],
    high_until: Option<Instant>,
}

impl Meter {
    fn new(now: Instant) -> Self {
        Self {
            origin: now,
            buckets: [Bucket::default(); WINDOW_BUCKETS],
            high_until: None,
        }
    }

    fn slot(&self, now: Instant) -> u64 {
        (now.saturating_duration_since(self.origin).as_millis() as u64) / WINDOW_BUCKET_MS
    }

    fn record(&mut self, now: Instant, class: PeerClass, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let slot = self.slot(now);
        let idx = (slot as usize) % WINDOW_BUCKETS;
        let bucket = &mut self.buckets[idx];
        if bucket.slot != slot {
            *bucket = Bucket {
                slot,
                bytes: [0; 3],
            };
        }
        bucket.bytes[class.index()] = bucket.bytes[class.index()].saturating_add(bytes as u64);
        let rates = self.rates_at(now);
        let total = rates[0] + rates[1] + rates[2];
        if total >= HIGH_BANDWIDTH_BYTES_PER_SEC {
            self.high_until = Some(now + HIGH_BANDWIDTH_HOLDOFF);
        }
    }

    fn rates_at(&self, now: Instant) -> [u64; 3] {
        let current = self.slot(now);
        let min_slot = current.saturating_sub((WINDOW_BUCKETS as u64).saturating_sub(1));
        let mut sums = [0u64; 3];
        for b in &self.buckets {
            if b.slot >= min_slot && b.slot <= current {
                for i in 0..3 {
                    sums[i] = sums[i].saturating_add(b.bytes[i]);
                }
            }
        }
        let window_ms = (WINDOW_BUCKETS as u64) * WINDOW_BUCKET_MS;
        [
            sums[0].saturating_mul(1000) / window_ms,
            sums[1].saturating_mul(1000) / window_ms,
            sums[2].saturating_mul(1000) / window_ms,
        ]
    }

    fn high_at(&mut self, now: Instant, total_bps: u64) -> bool {
        if total_bps >= HIGH_BANDWIDTH_BYTES_PER_SEC {
            self.high_until = Some(now + HIGH_BANDWIDTH_HOLDOFF);
            return true;
        }
        if let Some(until) = self.high_until {
            if now < until && total_bps > 0 {
                return true;
            }
            self.high_until = None;
        }
        false
    }
}

static SERVED_BLOCKS: AtomicU64 = AtomicU64::new(0);
static SERVED_BYTES: AtomicU64 = AtomicU64::new(0);
static METER: LazyLock<Mutex<Meter>> = LazyLock::new(|| Mutex::new(Meter::new(Instant::now())));

pub fn record_upload(class: PeerClass, bytes: usize) {
    if bytes == 0 {
        return;
    }
    SERVED_BLOCKS.fetch_add(1, Ordering::Relaxed);
    SERVED_BYTES.fetch_add(bytes as u64, Ordering::Relaxed);
    if let Ok(mut meter) = METER.lock() {
        meter.record(Instant::now(), class, bytes);
    }
}

pub fn sharing_snapshot() -> SharingSnapshot {
    let now = Instant::now();
    let (rates, high) = METER.lock().map_or(([0; 3], false), |mut meter| {
        let rates = meter.rates_at(now);
        let total = rates[0] + rates[1] + rates[2];
        let high = meter.high_at(now, total);
        (rates, high)
    });
    let total_bps = rates[0] + rates[1] + rates[2];
    let dominant_class = if rates[0] >= rates[1] && rates[0] >= rates[2] && rates[0] > 0 {
        PeerClass::LocalOrLan
    } else if rates[1] >= rates[2] && rates[1] > 0 {
        PeerClass::Friend
    } else {
        PeerClass::Other
    };
    let paused = is_sharing_paused();
    SharingSnapshot {
        total_bps,
        lan_bps: rates[0],
        friend_bps: rates[1],
        other_bps: rates[2],
        served_blocks: SERVED_BLOCKS.load(Ordering::Relaxed),
        served_bytes: SERVED_BYTES.load(Ordering::Relaxed),
        dominant_class,
        high_bandwidth: !paused && high,
        paused,
        mode: current_activity_mode(),
    }
}

pub fn format_rate(bps: u64) -> String {
    if bps >= 1024 * 1024 {
        format!("{:.1} MB/s", bps as f64 / (1024.0 * 1024.0))
    } else if bps >= 1024 {
        format!("{:.0} KB/s", bps as f64 / 1024.0)
    } else {
        format!("{bps} B/s")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_transport_classification_accepts_private_and_rejects_public_or_cgnat() {
        assert!(is_lan_transport(Some("local"), None));
        assert!(is_lan_transport(Some("ethernet"), Some("aa:bb:cc:dd:ee:ff")));
        assert!(is_lan_transport(Some("udp"), Some("192.168.1.42:39514")));
        assert!(is_lan_transport(Some("udp"), Some("10.0.0.8:39514")));
        assert!(is_lan_transport(Some("udp"), Some("172.20.1.5:39514")));
        assert!(is_lan_transport(Some("udp"), Some("127.0.0.1:39514")));
        assert!(is_lan_transport(Some("udp"), Some("169.254.10.2:39514")));
        assert!(is_lan_transport(Some("udp"), Some("[fe80::1%en0]:39514")));
        assert!(is_lan_transport(Some("udp"), Some("[fd12:3456::1]:39514")));
        assert!(is_lan_transport(Some("udp"), Some("[::1]:39514")));

        assert!(!is_lan_transport(Some("udp"), Some("8.8.8.8:39514")));
        assert!(!is_lan_transport(Some("udp"), Some("100.64.0.1:39514")));
        assert!(!is_lan_transport(Some("udp"), Some("172.32.0.1:39514")));
        assert!(!is_lan_transport(
            Some("websocket"),
            Some("wss://fips1.iris.to/fips")
        ));
        assert!(!is_lan_transport(Some("webrtc"), Some("02abcd")));
        assert!(!is_lan_transport(None, None));
    }

    #[test]
    fn upload_policy_matrix_respects_peer_class_activity_mobile_and_pause() {
        // Idle desktop: LAN & Friend unlimited, Other capped.
        assert_eq!(
            upload_limit_for(
                PeerClass::LocalOrLan,
                ActivityMode::Idle,
                SharePurpose::Background,
                false,
                false
            ),
            None
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Friend,
                ActivityMode::Idle,
                SharePurpose::Background,
                false,
                false
            ),
            None
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Friend,
                ActivityMode::Idle,
                SharePurpose::Background,
                true,
                false
            ),
            Some(MOBILE_IDLE_FRIEND_BYTES_PER_SEC)
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Other,
                ActivityMode::Idle,
                SharePurpose::Background,
                false,
                false
            ),
            Some(IDLE_OTHER_BYTES_PER_SEC)
        );

        // Active solo game: soft-throttle LAN & Friend, pause Other.
        assert_eq!(
            upload_limit_for(
                PeerClass::LocalOrLan,
                ActivityMode::SoloGame,
                SharePurpose::Background,
                false,
                false
            ),
            Some(SOLO_LAN_BYTES_PER_SEC)
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Friend,
                ActivityMode::SoloGame,
                SharePurpose::Background,
                false,
                false
            ),
            Some(SOLO_FRIEND_BYTES_PER_SEC)
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Other,
                ActivityMode::SoloGame,
                SharePurpose::Background,
                false,
                false
            ),
            Some(0)
        );

        // Active multiplayer: tighter LAN cap, background WAN paused; hosted release keeps bounded friend/other.
        assert_eq!(
            upload_limit_for(
                PeerClass::LocalOrLan,
                ActivityMode::Multiplayer,
                SharePurpose::Background,
                false,
                false
            ),
            Some(MULTIPLAYER_LAN_BYTES_PER_SEC)
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Friend,
                ActivityMode::Multiplayer,
                SharePurpose::Background,
                false,
                false
            ),
            Some(0)
        );
        assert_eq!(
            upload_limit_for(
                PeerClass::Friend,
                ActivityMode::Multiplayer,
                SharePurpose::HostedRelease,
                false,
                false
            ),
            Some(HOSTED_MULTIPLAYER_FRIEND_BYTES_PER_SEC)
        );

        // Manual pause denies all classes.
        assert_eq!(
            upload_limit_for(
                PeerClass::LocalOrLan,
                ActivityMode::Idle,
                SharePurpose::HostedRelease,
                false,
                true
            ),
            Some(0)
        );
    }

    #[test]
    fn rolling_meter_tracks_class_rates_and_high_bandwidth_holdoff() {
        let t0 = Instant::now();
        let mut meter = Meter::new(t0);
        meter.record(t0, PeerClass::LocalOrLan, 3 * 1024 * 1024);
        let rates = meter.rates_at(t0);
        // 3 MiB over a 2 s window = 1.5 MiB/s.
        assert_eq!(rates[PeerClass::LocalOrLan.index()], 1536 * 1024);
        assert!(meter.high_at(t0, rates[0]));

        // After the 2 s window expires, rate drops to 0 and high_bandwidth clears.
        let t_later = t0 + Duration::from_secs(3);
        let later_rates = meter.rates_at(t_later);
        assert_eq!(later_rates, [0, 0, 0]);
        assert!(!meter.high_at(t_later, 0));
    }
}
