//! Persisted direct-host session credentials and exclusive OS file lease so
//! restarting the native app preserves the same `#join=` invite link, seed,
//! and host world save until the user explicitly chooses Stop hosting.
use super::announce::{Access, HostResumeCredentials};
use anyhow::{Context, Result, ensure};
use fips_core::Identity;
use nostr::SecretKey;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const HOST_SESSION_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_HOST_SESSION_FILE_BYTES: u64 = 4096;
const MAX_GAME_LINK_LEN: usize = 512;
const MAX_HOST_SCAN_ENTRIES: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredHostSession {
    pub fips_secret_key: String,
    pub room_secret: String,
    pub access: String,
    pub max_players: u16,
    pub seed: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anon_publisher_secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub game_link: Option<String>,
    #[serde(default)]
    pub autostart: bool,
    pub started_at: u64,
    pub updated_at: u64,
    pub expires_at: u64,
}

impl StoredHostSession {
    pub fn to_resume_credentials(&self) -> Option<HostResumeCredentials> {
        let fips_bytes: [u8; 32] = hex::decode(&self.fips_secret_key).ok()?.try_into().ok()?;
        let anon_publisher_secret = match self.anon_publisher_secret.as_deref() {
            Some(hex_sk) => Some(hex::decode(hex_sk).ok()?.try_into().ok()?),
            None => None,
        };
        Some(HostResumeCredentials {
            fips_secret_key: fips_bytes,
            room_secret: self.room_secret.clone(),
            anon_publisher_secret,
            started_at: self.started_at,
        })
    }

    pub fn parsed_access(&self) -> Option<Access> {
        Access::parse(&self.access).ok()
    }
}

pub struct HostLease {
    _file: File,
}

impl HostLease {
    pub fn try_acquire(saves: &Path, package_id: &str) -> Option<Self> {
        if !is_safe_id(package_id) {
            return None;
        }
        fs::create_dir_all(saves).ok()?;
        let path = host_lock_path(saves, package_id);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        file.try_lock().ok()?;
        Some(Self { _file: file })
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains("..")
        && !id.chars().any(|c| c.is_control())
}

pub fn host_session_path(saves: &Path, package_id: &str) -> PathBuf {
    saves.join(format!("{package_id}.host.json"))
}

pub fn host_lock_path(saves: &Path, package_id: &str) -> PathBuf {
    saves.join(format!("{package_id}.host.lock"))
}

pub fn host_save_path(saves: &Path, package_id: &str) -> PathBuf {
    saves.join(format!("{package_id}.host.save"))
}

fn is_lower_hex(s: &str) -> bool {
    s.bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_fips_secret(hex_sk: &str) -> bool {
    if hex_sk.len() != 64 || !is_lower_hex(hex_sk) || hex_sk.bytes().all(|b| b == b'0') {
        return false;
    }
    let Ok(bytes) = hex::decode(hex_sk) else {
        return false;
    };
    let Ok(arr): Result<[u8; 32], _> = bytes.try_into() else {
        return false;
    };
    Identity::from_secret_bytes(&arr).is_ok()
}

fn is_valid_nostr_secret(hex_sk: &str) -> bool {
    if hex_sk.len() != 64 || !is_lower_hex(hex_sk) || hex_sk.bytes().all(|b| b == b'0') {
        return false;
    }
    SecretKey::from_hex(hex_sk).is_ok()
}

fn is_valid_room_secret(secret: &str) -> bool {
    (32..=64).contains(&secret.len()) && secret.len().is_multiple_of(2) && is_lower_hex(secret)
}

fn clean_optional_link(value: Option<String>) -> Option<String> {
    let s = value?;
    let trimmed = s.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_GAME_LINK_LEN
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn validate(mut row: StoredHostSession, now: u64) -> Option<StoredHostSession> {
    if !is_valid_fips_secret(&row.fips_secret_key) || !is_valid_room_secret(&row.room_secret) {
        return None;
    }
    let access = Access::parse(&row.access).ok()?;
    row.access = access.as_str().to_owned();
    row.max_players = row.max_players.clamp(2, 64);
    if let Some(ref anon) = row.anon_publisher_secret
        && !is_valid_nostr_secret(anon)
    {
        return None;
    }
    row.game_link = clean_optional_link(row.game_link);
    if row.started_at == 0 || row.updated_at == 0 {
        return None;
    }
    let max_expires = row
        .updated_at
        .saturating_add(HOST_SESSION_TTL_MS)
        .min(now.saturating_add(HOST_SESSION_TTL_MS));
    row.expires_at = row.expires_at.min(max_expires);
    if row.expires_at <= now {
        return None;
    }
    Some(row)
}

pub fn load(saves: &Path, package_id: &str, now: u64) -> Option<StoredHostSession> {
    if !is_safe_id(package_id) {
        return None;
    }
    let path = host_session_path(saves, package_id);
    let file = match File::open(&path) {
        Ok(f) => f,
        Err(_) => return None,
    };
    let len = file.metadata().ok()?.len();
    if len == 0 || len > MAX_HOST_SESSION_FILE_BYTES {
        let _ = fs::remove_file(&path);
        return None;
    }
    let mut raw = String::new();
    if file
        .take(MAX_HOST_SESSION_FILE_BYTES + 1)
        .read_to_string(&mut raw)
        .is_err()
    {
        let _ = fs::remove_file(&path);
        return None;
    }
    let parsed: StoredHostSession = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            let _ = fs::remove_file(&path);
            return None;
        }
    };
    match validate(parsed, now) {
        Some(valid) => Some(valid),
        None => {
            let _ = fs::remove_file(&path);
            None
        }
    }
}

pub fn has_saved(saves: &Path, package_id: &str) -> bool {
    load(saves, package_id, now_ms()).is_some()
}

pub fn save(saves: &Path, package_id: &str, session: &StoredHostSession) -> Result<()> {
    ensure!(is_safe_id(package_id), "Invalid package identifier");
    let now = session.updated_at.max(1);
    let valid = validate(session.clone(), now.saturating_sub(1))
        .context("Invalid host session record")?;
    fs::create_dir_all(saves)?;
    let path = host_session_path(saves, package_id);
    let bytes = serde_json::to_vec(&valid)?;
    ensure!(
        bytes.len() as u64 <= MAX_HOST_SESSION_FILE_BYTES,
        "Host session record too large"
    );
    let mut tmp = tempfile::NamedTempFile::new_in(saves)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tmp
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600));
    }
    tmp.write_all(&bytes)?;
    tmp.persist(&path)?;
    Ok(())
}

pub fn clear(saves: &Path, package_id: &str) {
    if !is_safe_id(package_id) {
        return;
    }
    let _ = fs::remove_file(host_session_path(saves, package_id));
    let _ = fs::remove_file(host_save_path(saves, package_id));
}

pub fn set_autostart(saves: &Path, package_id: &str, autostart: bool) {
    if !is_safe_id(package_id) {
        return;
    }
    if let Some(mut rec) = load(saves, package_id, now_ms())
        && rec.autostart != autostart
    {
        rec.autostart = autostart;
        let _ = save(saves, package_id, &rec);
    }
}

/// Finds the most recently updated unexpired persisted host session marked
/// `autostart == true` that passes `is_installed`, is unlocked, and (when
/// `access.requires_auth()`) has signing keys available (`has_keys` is called
/// lazily at most once). Clears `autostart` on disk before returning so a
/// startup failure or crash cannot cause an infinite launch loop; successful
/// host resume sets `autostart` back to `true`.
pub fn take_autostart_matching(
    saves: &Path,
    now: u64,
    mut is_installed: impl FnMut(&str) -> bool,
    mut has_keys: impl FnMut() -> bool,
) -> Option<String> {
    let entries = fs::read_dir(saves).ok()?;
    let mut checked_keys: Option<bool> = None;
    let mut best: Option<(String, StoredHostSession)> = None;
    for entry in entries.take(MAX_HOST_SCAN_ENTRIES).flatten() {
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(package_id) = name_str.strip_suffix(".host.json") else {
            continue;
        };
        if !is_safe_id(package_id) || !is_installed(package_id) {
            continue;
        }
        let Some(rec) = load(saves, package_id, now) else {
            continue;
        };
        if !rec.autostart {
            continue;
        }
        let Some(access) = rec.parsed_access() else {
            continue;
        };
        if access.requires_auth() {
            let ok = *checked_keys.get_or_insert_with(&mut has_keys);
            if !ok {
                continue;
            }
        }
        let Some(lease) = HostLease::try_acquire(saves, package_id) else {
            continue;
        };
        drop(lease);
        let replace = match best.as_ref() {
            None => true,
            Some((best_id, best_rec)) => {
                rec.updated_at > best_rec.updated_at
                    || (rec.updated_at == best_rec.updated_at && package_id > best_id.as_str())
            }
        };
        if replace {
            best = Some((package_id.to_owned(), rec));
        }
    }
    let (package_id, mut rec) = best?;
    rec.autostart = false;
    let _ = save(saves, &package_id, &rec);
    Some(package_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record(access: &str, autostart: bool, updated_at: u64) -> StoredHostSession {
        let id = Identity::generate();
        StoredHostSession {
            fips_secret_key: hex::encode(id.keypair().secret_key().secret_bytes()),
            room_secret: "aa".repeat(24),
            access: access.to_owned(),
            max_players: 16,
            seed: 42,
            anon_publisher_secret: None,
            game_link: None,
            autostart,
            started_at: 1_700_000_000,
            updated_at,
            expires_at: updated_at + HOST_SESSION_TTL_MS,
        }
    }

    #[test]
    fn take_autostart_picks_newest_installed_and_respects_auth_and_locks() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_700_000_100_000u64;

        // Legacy record without autostart defaults to false.
        let legacy = sample_record("open", false, now);
        save(dir.path(), "legacy_game", &legacy).unwrap();

        // Older autostart game.
        save(
            dir.path(),
            "game_old",
            &sample_record("open", true, now - 5_000),
        )
        .unwrap();
        // Newer autostart game, but uninstalled.
        save(
            dir.path(),
            "game_uninstalled",
            &sample_record("open", true, now - 1_000),
        )
        .unwrap();
        // Newest autostart game requiring auth.
        save(
            dir.path(),
            "game_follows",
            &sample_record("follows", true, now),
        )
        .unwrap();

        // Without keys, skips `game_follows` and uninstalled `game_uninstalled`, picks `game_old`.
        let mut key_checks = 0;
        let picked = take_autostart_matching(
            dir.path(),
            now + 100,
            |id| id != "game_uninstalled",
            || {
                key_checks += 1;
                false
            },
        );
        assert_eq!(picked.as_deref(), Some("game_old"));
        assert_eq!(key_checks, 1, "keys should be checked lazily once");
        // `game_old` now has autostart=false to prevent crash loops, while key stays saved.
        let reloaded = load(dir.path(), "game_old", now + 100).unwrap();
        assert!(!reloaded.autostart);

        // With keys, `game_follows` is picked (unless locked).
        let lease = HostLease::try_acquire(dir.path(), "game_follows").unwrap();
        assert_eq!(
            take_autostart_matching(dir.path(), now + 100, |id| id != "game_uninstalled", || true),
            None
        );
        drop(lease);
        assert_eq!(
            take_autostart_matching(dir.path(), now + 100, |id| id != "game_uninstalled", || true)
                .as_deref(),
            Some("game_follows")
        );
        // Once taken, nothing installed is left to autostart.
        assert_eq!(
            take_autostart_matching(dir.path(), now + 100, |id| id != "game_uninstalled", || true),
            None
        );
    }

    #[test]
    fn legacy_json_without_autostart_field_deserializes_as_false() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_700_000_100_000u64;
        let id = Identity::generate();
        let raw = serde_json::json!({
            "fipsSecretKey": hex::encode(id.keypair().secret_key().secret_bytes()),
            "roomSecret": "bb".repeat(24),
            "access": "open",
            "maxPlayers": 32,
            "seed": 1,
            "startedAt": 1_700_000_000u64,
            "updatedAt": now,
            "expiresAt": now + HOST_SESSION_TTL_MS,
        });
        fs::write(host_session_path(dir.path(), "oldpkg"), raw.to_string()).unwrap();
        let loaded = load(dir.path(), "oldpkg", now + 10).unwrap();
        assert!(!loaded.autostart);
        assert_eq!(
            take_autostart_matching(dir.path(), now + 10, |_| true, || true),
            None
        );
    }
}
