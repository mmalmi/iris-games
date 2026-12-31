//! Local-only private friends, encrypted presence channels, and direct FIPS messaging.
//! No public friend lists or public online presence events are ever published or fetched.
use crate::{
    net::PeerInfo,
    settings::{Preferences, Settings},
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{Keys, PublicKey, Timestamp};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};
use tokio::sync::{mpsc, watch};

pub mod protocol;
mod transport;

use protocol::{
    DecryptedPresence, DecryptedPresenceResult, FriendPresenceGrant, FriendSignal,
    OpenedFriendWrap, PresenceChannel, build_friend_wrap,
};

const WEEK: u64 = 7 * 24 * 3600;
const REQUEST_LIMIT: usize = 20;
const MAX_THREADS: usize = 64;
const MAX_FRIENDS: usize = 128;
const MAX_CONTACTS: usize = 256;
const MAX_SEEN_WRAPS: usize = 512;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Requests {
    #[default]
    Everyone,
    Recent,
    Off,
}
impl Requests {
    pub fn label(self) -> &'static str {
        match self {
            Self::Everyone => "Everyone",
            Self::Recent => "Recent players",
            Self::Off => "Off",
        }
    }
    pub fn next(self) -> Self {
        match self {
            Self::Everyone => Self::Recent,
            Self::Recent => Self::Off,
            Self::Off => Self::Everyone,
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Message {
    pub mine: bool,
    pub text: String,
    pub id: String,
    pub delivered: bool,
    pub failed: bool,
    pub created_at: u64,
}

#[derive(Default, Serialize)]
pub struct Thread {
    pub key: String,
    pub name: String,
    pub online: bool,
    pub status: String,
    pub lan: bool,
    pub friend: bool,
    pub request: bool,
    pub outgoing: bool,
    pub unread: usize,
    pub messages: Vec<Message>,
    #[serde(skip)]
    updated: u64,
    #[serde(skip)]
    burst: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LanPeer {
    pub key: String,
    pub name: String,
    pub relation: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredFriend {
    added_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grant: Option<FriendPresenceGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    granted_epoch: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IncomingRequest {
    received_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grant: Option<FriendPresenceGrant>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contacts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel: Option<PresenceChannel>,
    #[serde(default)]
    friends: BTreeMap<String, StoredFriend>,
    #[serde(default)]
    outgoing: BTreeMap<String, u64>,
    #[serde(default)]
    incoming: BTreeMap<String, IncomingRequest>,
    #[serde(default)]
    played: BTreeMap<String, u64>,
    #[serde(default)]
    dismissed: BTreeMap<String, u64>,
    #[serde(default)]
    arrivals: BTreeMap<String, u64>,
    #[serde(default)]
    seen_wraps: Vec<String>,
}

fn recent(map: &BTreeMap<String, u64>, key: &str, now: u64) -> bool {
    map.get(key)
        .is_some_and(|&seen| seen <= now && now - seen < WEEK)
}

fn record(map: &mut BTreeMap<String, u64>, key: &str, now: u64) {
    if map.len() >= MAX_CONTACTS
        && !map.contains_key(key)
        && let Some(old) = map
            .iter()
            .min_by_key(|(_, time)| *time)
            .map(|(id, _)| id.clone())
    {
        map.remove(&old);
    }
    map.insert(key.into(), now);
}

impl Contacts {
    fn prune(&mut self, now: u64) {
        for map in [&mut self.played, &mut self.dismissed, &mut self.arrivals] {
            map.retain(|_, at| *at <= now && now - *at < WEEK);
        }
        self.incoming.retain(|pk, req| {
            req.received_at <= now
                && now - req.received_at < WEEK
                && !self.dismissed.contains_key(pk)
                && !self.friends.contains_key(pk)
        });
    }

    fn ensure_channel(&mut self, now: u64) -> PresenceChannel {
        if let Some(ch) = &self.channel
            && ch.is_valid()
        {
            return ch.clone();
        }
        let ch = PresenceChannel::generate(0, now);
        self.channel = Some(ch.clone());
        ch
    }

    fn rotate_channel(&mut self, now: u64) -> (Option<PresenceChannel>, PresenceChannel) {
        let old = self.channel.take().filter(PresenceChannel::is_valid);
        let prev_epoch = old.as_ref().map_or(0, |c| c.epoch);
        let next = PresenceChannel::generate(prev_epoch, now);
        self.channel = Some(next.clone());
        for friend in self.friends.values_mut() {
            friend.granted_epoch = None;
        }
        (old, next)
    }

    fn grants(&self) -> Vec<FriendPresenceGrant> {
        self.friends
            .values()
            .filter_map(|f| f.grant.clone())
            .filter(FriendPresenceGrant::is_valid)
            .collect()
    }
}

struct Link {
    send: mpsc::Sender<transport::Send>,
    events: mpsc::Receiver<transport::Update>,
    config: watch::Sender<transport::TransportConfig>,
}

#[derive(Default)]
pub struct Friends {
    owner: String,
    keys: Option<Keys>,
    link: Option<Link>,
    online_mode: bool,
    relay_online: bool,
    lan_advertising: bool,
    show_on_lan: bool,
    lan_enabled: bool,
    browsing: bool,
    display_name: Option<String>,
    pub connected: bool,
    pub threads: Vec<Thread>,
    pub lan_peers: Vec<LanPeer>,
    pub error: Option<String>,
    active: Option<String>,
    presence: HashMap<String, DecryptedPresence>,
    lan_discovered: HashMap<String, transport::DiscoveredLanPeer>,
    lan_friends: HashSet<String>,
    cleared_at: HashMap<String, u64>,
    path: Option<PathBuf>,
    contacts: Contacts,
    policy: Requests,
    quiet: bool,
    incoming_alert: Option<String>,
    seen: std::collections::VecDeque<(String, String)>,
    last_expire: u64,
}

fn now() -> u64 {
    Timestamp::now().as_secs()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn valid_key(key: &str) -> bool {
    key.len() == 64 && PublicKey::from_hex(key).is_ok()
}

impl Friends {
    pub(crate) fn stop(&mut self) {
        let browsing = self.browsing;
        let show_on_lan = self.show_on_lan;
        let lan_enabled = self.lan_enabled;
        let policy = self.policy;
        let quiet = self.quiet;
        *self = Self {
            owner: std::mem::take(&mut self.owner),
            path: self.path.take(),
            contacts: std::mem::take(&mut self.contacts),
            browsing,
            show_on_lan,
            lan_enabled,
            policy,
            quiet,
            ..Default::default()
        };
        if self.browsing && self.lan_enabled {
            self.ensure_guest_browser();
        }
    }

    fn transport_config(&self) -> transport::TransportConfig {
        transport::TransportConfig {
            online: self.online_mode && self.keys.is_some(),
            show_on_lan: self.show_on_lan,
            lan_enabled: self.lan_enabled,
            browsing: self.browsing,
            display_name: self.display_name.clone(),
            channel: self
                .contacts
                .channel
                .as_ref()
                .filter(|c| c.is_valid())
                .cloned(),
            grants: self.contacts.grants(),
            friend_keys: self.contacts.friends.keys().cloned().collect(),
        }
    }

    fn ensure_guest_browser(&mut self) {
        if self.keys.is_some() {
            return;
        }
        if self.browsing && self.lan_enabled {
            if self.link.is_none() {
                if let Ok(link) = transport::start(None, self.transport_config()) {
                    self.link = Some(link);
                }
            } else {
                self.push_transport_config();
            }
        } else if self.link.take().is_some() {
            self.lan_discovered.clear();
            self.lan_friends.clear();
            self.lan_peers.clear();
        }
    }

    fn update_connected(&mut self) {
        let any_online = self.relay_online || self.lan_advertising;
        self.connected = self.online_mode && any_online;
        if !self.online_mode || any_online {
            self.error = None;
        }
    }

    pub(crate) fn set_online(&mut self, online: bool) {
        self.online_mode = online;
        if !online {
            self.relay_online = false;
            self.lan_advertising = false;
            self.connected = false;
            self.error = None;
        }
        self.push_transport_config();
    }

    pub(crate) fn set_display_name(&mut self, name: Option<String>) {
        if self.display_name != name {
            self.display_name = name;
            self.push_transport_config();
        }
    }

    pub fn set_browsing(&mut self, browsing: bool) {
        if self.browsing == browsing {
            if browsing && self.keys.is_none() && self.lan_enabled && self.link.is_none() {
                self.ensure_guest_browser();
            }
            return;
        }
        self.browsing = browsing;
        if self.keys.is_none() {
            self.ensure_guest_browser();
        } else {
            self.push_transport_config();
        }
    }

    pub fn browsing(&self) -> bool {
        self.browsing
    }

    pub fn refresh_lan(&mut self) {
        if !self.lan_enabled {
            return;
        }
        if self.keys.is_none() && self.browsing && self.link.is_none() {
            self.ensure_guest_browser();
        }
        if let Some(link) = &self.link {
            let _ = link.send.try_send(transport::Send::RefreshLan);
        }
    }

    pub(crate) fn set_account(&mut self, owner: PublicKey, root: &Path) {
        self.owner = owner.to_hex();
        self.keys = None;
        self.link = None;
        self.relay_online = false;
        self.lan_advertising = false;
        self.connected = false;
        self.presence.clear();
        self.lan_discovered.clear();
        self.lan_friends.clear();
        self.lan_peers.clear();
        self.cleared_at.clear();
        self.threads.clear();
        self.contacts = Contacts::default();
        if !cfg!(target_os = "android") {
            let path = root.join(format!("friends-{}.json", self.owner));
            if let Ok(file) = std::fs::File::open(&path)
                && file.metadata().is_ok_and(|m| m.len() < 262_144)
            {
                self.contacts = serde_json::from_reader(file).unwrap_or_default();
            }
            self.contacts.prune(now());
            self.path = Some(path);
        }
        self.reconcile(now());
    }

    pub(crate) fn start(&mut self, keys: Keys, online: bool) -> Result<()> {
        ensure!(keys.public_key().to_hex() == self.owner, "Profile changed");
        let at = now();
        let _ = self.contacts.ensure_channel(at);
        let _ = self.persist();
        self.online_mode = online;
        self.relay_online = false;
        self.lan_advertising = false;
        self.keys = Some(keys.clone());
        let initial = self.transport_config();
        self.link = Some(transport::start(Some(keys), initial)?);
        self.flush_pending_grants();
        self.reconcile(at);
        Ok(())
    }

    fn push_transport_config(&self) {
        if let Some(link) = &self.link {
            link.config.send_replace(self.transport_config());
        }
    }

    fn persist(&self) -> Result<()> {
        if let Some(path) = &self.path {
            let tmp =
                tempfile::NamedTempFile::new_in(path.parent().context("Missing data folder")?)?;
            serde_json::to_writer(&tmp, &self.contacts)?;
            tmp.persist(path)?;
        }
        Ok(())
    }

    pub fn configure(&mut self, prefs: &Preferences) {
        self.quiet = prefs.disable_message_notices;
        if self.quiet {
            self.incoming_alert = None;
        }
        let next_lan_enabled = !prefs.disable_peers;
        let next_show_on_lan = prefs.show_on_lan;
        let next_name = prefs.account().map(|a| a.name.clone());
        let transport_changed = self.lan_enabled != next_lan_enabled
            || self.show_on_lan != next_show_on_lan
            || self.display_name != next_name;
        self.lan_enabled = next_lan_enabled;
        self.show_on_lan = next_show_on_lan;
        self.display_name = next_name;
        if !self.lan_enabled {
            self.lan_advertising = false;
            self.lan_discovered.clear();
            self.lan_friends.clear();
            self.lan_peers.clear();
            self.update_connected();
        }
        let policy_changed = self.policy != prefs.requests;
        if policy_changed {
            self.policy = prefs.requests;
            self.prune_incoming_by_policy(now());
            let _ = self.persist();
        }
        if policy_changed || !self.lan_enabled {
            self.reconcile(now());
        }
        if self.keys.is_none() {
            self.ensure_guest_browser();
        } else if transport_changed {
            self.push_transport_config();
        }
    }

    pub fn played_with(&mut self, peers: &[PeerInfo]) {
        if !self.owner.is_empty() && self.policy != Requests::Off {
            self.note_players(
                peers.iter().filter_map(|peer| peer.pubkey.as_deref()),
                now(),
            );
        }
    }

    fn note_players<'a>(&mut self, keys: impl Iterator<Item = &'a str>, at: u64) {
        let mut changed = false;
        for key in keys.take(64) {
            if key != self.owner
                && !self
                    .contacts
                    .played
                    .get(key)
                    .is_some_and(|&t| at.saturating_sub(t) < 3600)
                && valid_key(key)
            {
                record(&mut self.contacts.played, key, at);
                changed = true;
            }
        }
        if changed {
            let _ = self.persist();
        }
    }

    pub fn incoming(&mut self) -> Option<String> {
        self.incoming_alert.take()
    }

    pub fn focus(&mut self, key: Option<&str>) {
        self.active = key.map(str::to_owned);
        if let Some(row) = self
            .threads
            .iter_mut()
            .find(|t| Some(t.key.as_str()) == key)
        {
            row.unread = 0;
        }
    }

    pub fn enabled(&self) -> bool {
        self.keys.is_some() && self.link.is_some()
    }

    pub fn signed_in(&self) -> bool {
        self.keys.is_some()
    }

    pub fn active_transport(&self) -> bool {
        self.link.is_some()
    }

    pub fn lan_enabled(&self) -> bool {
        self.lan_enabled
    }

    pub fn lan_visible(&self) -> bool {
        self.show_on_lan && self.lan_enabled
    }

    pub fn online_mode(&self) -> bool {
        self.online_mode
    }

    fn is_friend(&self, key: &str) -> bool {
        self.contacts.friends.contains_key(key)
    }

    fn is_lan_online(&self, key: &str, at: u64) -> bool {
        self.lan_discovered
            .get(key)
            .is_some_and(|p| p.expires_at > at)
            || (self.is_friend(key) && self.lan_friends.contains(key))
    }

    fn display_name_for(&self, key: &str, pk: PublicKey) -> String {
        if let Some(lan) = self.lan_discovered.get(key)
            && crate::names::is_valid_display_name(&lan.name)
        {
            return lan.name.clone();
        }
        crate::names::fallback(pk)
    }

    fn eligible_for_request(&self, key: &str, at: u64) -> bool {
        !recent(&self.contacts.dismissed, key, at)
            && match self.policy {
                Requests::Off => false,
                Requests::Recent => recent(&self.contacts.played, key, at),
                Requests::Everyone => true,
            }
    }

    fn prune_incoming_by_policy(&mut self, at: u64) {
        let policy = self.policy;
        let played = &self.contacts.played;
        let dismissed = &self.contacts.dismissed;
        self.contacts.incoming.retain(|pk, _| {
            !recent(dismissed, pk, at)
                && match policy {
                    Requests::Off => false,
                    Requests::Recent => recent(played, pk, at),
                    Requests::Everyone => true,
                }
        });
    }

    fn status_text(&self, key: &str, at: u64) -> (bool, String, bool) {
        let lan = self.is_lan_online(key, at);
        if let Some(p) = self.presence.get(key).filter(|p| p.expires_at > at) {
            if p.status == "playing"
                && let Some(game) = &p.game_name
            {
                return (true, format!("Playing {game}"), lan);
            }
            return (true, "Online".into(), lan);
        }
        if lan {
            return (true, "Online".into(), true);
        }
        (false, "Offline".into(), false)
    }

    fn reconcile(&mut self, at: u64) {
        self.contacts.prune(at);
        self.presence
            .retain(|pk, p| p.expires_at > at && self.contacts.friends.contains_key(pk));
        self.lan_discovered
            .retain(|pk, p| p.expires_at > at && pk != &self.owner);
        let mut rows = std::mem::take(&mut self.threads);
        rows.retain_mut(|row| {
            if let Some(lan) = self.lan_discovered.get(&row.key)
                && crate::names::is_valid_display_name(&lan.name)
            {
                row.name = lan.name.clone();
            }
            if self.is_friend(&row.key) {
                row.friend = true;
                row.request = false;
                row.outgoing = false;
                let (online, status, lan) = self.status_text(&row.key, at);
                row.online = online;
                row.status = status;
                row.lan = lan;
                return true;
            }
            if self.contacts.incoming.contains_key(&row.key) {
                let lan = self.is_lan_online(&row.key, at);
                row.friend = false;
                row.request = true;
                row.outgoing = false;
                row.lan = lan;
                row.online = lan;
                row.status = "Friend request".into();
                return true;
            }
            if self.is_lan_online(&row.key, at) {
                row.friend = false;
                row.request = false;
                row.outgoing = self.contacts.outgoing.contains_key(&row.key);
                row.lan = true;
                row.online = true;
                row.status = "Local network".into();
                return true;
            }
            if !row.messages.is_empty() {
                row.friend = false;
                row.request = false;
                row.outgoing = self.contacts.outgoing.contains_key(&row.key);
                row.lan = false;
                row.online = false;
                row.status = "Offline".into();
                return true;
            }
            false
        });
        self.threads = rows;

        let mut friend_keys: Vec<String> = self.contacts.friends.keys().cloned().collect();
        friend_keys.sort_unstable();
        for key in friend_keys {
            if self.threads.len() >= MAX_THREADS {
                break;
            }
            self.thread(&key, false, at);
        }
        let mut req_keys: Vec<String> = self.contacts.incoming.keys().cloned().collect();
        req_keys.sort_unstable();
        for key in req_keys {
            if self.threads.len() >= MAX_THREADS {
                break;
            }
            self.thread(&key, true, at);
        }
        let mut lan_keys: Vec<String> = self
            .lan_discovered
            .keys()
            .filter(|k| {
                *k != &self.owner && !self.is_friend(k) && !self.contacts.incoming.contains_key(*k)
            })
            .cloned()
            .collect();
        lan_keys.sort_unstable();
        for key in lan_keys {
            if self.threads.len() >= MAX_THREADS {
                break;
            }
            self.thread(&key, false, at);
        }
        self.threads.sort_by(|a, b| {
            b.unread
                .cmp(&a.unread)
                .then_with(|| b.friend.cmp(&a.friend))
                .then_with(|| a.request.cmp(&b.request))
                .then_with(|| b.online.cmp(&a.online))
                .then_with(|| b.lan.cmp(&a.lan))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.key.cmp(&b.key))
        });

        let mut peers: Vec<LanPeer> = self
            .lan_discovered
            .values()
            .filter(|p| p.pubkey != self.owner)
            .map(|p| {
                let relation = if self.is_friend(&p.pubkey) {
                    "friend"
                } else if self.contacts.incoming.contains_key(&p.pubkey) {
                    "incoming"
                } else if self.contacts.outgoing.contains_key(&p.pubkey) {
                    "outgoing"
                } else {
                    "none"
                };
                LanPeer {
                    key: p.pubkey.clone(),
                    name: p.name.clone(),
                    relation: relation.into(),
                }
            })
            .collect();
        peers.sort_by(|a, b| {
            a.name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
                .then_with(|| a.key.cmp(&b.key))
        });
        self.lan_peers = peers;

        if self
            .incoming_alert
            .as_ref()
            .is_some_and(|key| !self.is_friend(key) && !self.is_lan_online(key, at))
        {
            self.incoming_alert = None;
        }
    }

    fn thread(&mut self, key: &str, request: bool, at: u64) -> Option<&mut Thread> {
        if let Some(pos) = self.threads.iter().position(|row| row.key == key) {
            return self.threads.get_mut(pos);
        }
        let pk = PublicKey::from_hex(key).ok()?;
        if self.threads.len() >= MAX_THREADS {
            let index = self
                .threads
                .iter()
                .position(|t| t.messages.is_empty() && !t.request && !t.online)?;
            self.threads.remove(index);
        }
        let friend = self.is_friend(key);
        let outgoing = !friend && self.contacts.outgoing.contains_key(key);
        let (online, status, lan) = if request {
            let lan = self.is_lan_online(key, at);
            (lan, "Friend request".into(), lan)
        } else if friend {
            self.status_text(key, at)
        } else {
            let lan = self.is_lan_online(key, at);
            (
                lan,
                if lan {
                    "Local network".into()
                } else {
                    "Offline".into()
                },
                lan,
            )
        };
        let name = self.display_name_for(key, pk);
        self.threads.push(Thread {
            key: key.to_owned(),
            name,
            online,
            status,
            lan,
            friend,
            request,
            outgoing,
            unread: 0,
            messages: Vec::new(),
            updated: at,
            burst: 0,
        });
        self.threads.last_mut()
    }

    fn publish_grant(&mut self, key: &str) {
        let Some(keys) = self.keys.as_ref() else {
            return;
        };
        let Some(link) = self.link.as_ref() else {
            return;
        };
        let Ok(recipient) = PublicKey::from_hex(key) else {
            return;
        };
        let at = now();
        let ch = self.contacts.ensure_channel(at);
        let signal = FriendSignal::PresenceGrant {
            channel_pk: ch.channel_pk.clone(),
            read_sk: ch.read_sk.clone(),
            epoch: ch.epoch,
        };
        if let Ok(wrap) = build_friend_wrap(keys, recipient, &signal, at)
            && link
                .send
                .try_send(transport::Send::PublishWrap(wrap))
                .is_ok()
            && let Some(friend) = self.contacts.friends.get_mut(key)
        {
            friend.granted_epoch = Some(ch.epoch);
            let _ = self.persist();
        }
    }

    fn flush_pending_grants(&mut self) {
        let Some(epoch) = self.contacts.channel.as_ref().map(|c| c.epoch) else {
            return;
        };
        let pending: Vec<String> = self
            .contacts
            .friends
            .iter()
            .filter(|(_, f)| f.granted_epoch != Some(epoch))
            .map(|(k, _)| k.clone())
            .collect();
        for pk in pending {
            self.publish_grant(&pk);
        }
    }

    pub fn add_friend(&mut self, key: &str) -> Result<()> {
        ensure!(valid_key(key) && key != self.owner, "Invalid profile.");
        let at = now();
        self.contacts.dismissed.remove(key);
        if self.contacts.friends.contains_key(key) {
            self.publish_grant(key);
            return Ok(());
        }
        if let Some(incoming) = self.contacts.incoming.remove(key) {
            self.contacts.outgoing.remove(key);
            self.insert_friend(key, incoming.grant, at);
            self.push_transport_config();
            self.publish_grant(key);
            self.reconcile(at);
            return self.persist();
        }
        self.contacts.outgoing.insert(key.into(), at);
        if let Some(keys) = self.keys.as_ref()
            && let Some(link) = self.link.as_ref()
            && let Ok(recipient) = PublicKey::from_hex(key)
            && let Ok(wrap) = build_friend_wrap(keys, recipient, &FriendSignal::FriendRequest, at)
        {
            let _ = link.send.try_send(transport::Send::PublishWrap(wrap));
        }
        self.reconcile(at);
        self.persist()
    }

    pub fn remove_friend(&mut self, key: &str) -> Result<()> {
        let at = now();
        let had_friend = self.contacts.friends.remove(key).is_some();
        self.contacts.outgoing.remove(key);
        self.contacts.incoming.remove(key);
        self.presence.remove(key);
        self.cleared_at.remove(key);
        if had_friend {
            let (old_ch, _next_ch) = self.contacts.rotate_channel(at);
            if let Some(old) = old_ch
                && let Some(link) = self.link.as_ref()
            {
                let _ = link.send.try_send(transport::Send::ClearChannel(old));
            }
            self.push_transport_config();
            self.flush_pending_grants();
        }
        self.reconcile(at);
        self.persist()
    }

    pub fn cancel_request(&mut self, key: &str) -> Result<()> {
        self.contacts.outgoing.remove(key);
        self.reconcile(now());
        self.persist()
    }

    fn insert_friend(&mut self, key: &str, grant: Option<FriendPresenceGrant>, at: u64) {
        if self.contacts.friends.len() >= MAX_FRIENDS
            && !self.contacts.friends.contains_key(key)
            && let Some(old) = self
                .contacts
                .friends
                .iter()
                .min_by_key(|(_, f)| f.added_at)
                .map(|(k, _)| k.clone())
        {
            self.contacts.friends.remove(&old);
        }
        self.contacts.friends.insert(
            key.into(),
            StoredFriend {
                added_at: at,
                grant,
                granted_epoch: None,
            },
        );
    }

    fn apply_wrap(&mut self, opened: OpenedFriendWrap, at: u64) -> bool {
        if self.contacts.seen_wraps.contains(&opened.wrap_id) {
            return false;
        }
        self.contacts.seen_wraps.push(opened.wrap_id.clone());
        if self.contacts.seen_wraps.len() > MAX_SEEN_WRAPS {
            self.contacts.seen_wraps.remove(0);
        }
        let sender = opened.sender;
        if !valid_key(&sender) || sender == self.owner {
            return false;
        }
        self.contacts.prune(at);

        match opened.signal {
            FriendSignal::FriendRequest => {
                if self.contacts.friends.contains_key(&sender) {
                    let ch = self.contacts.ensure_channel(at);
                    if self
                        .contacts
                        .friends
                        .get(&sender)
                        .is_some_and(|f| f.granted_epoch != Some(ch.epoch))
                    {
                        self.publish_grant(&sender);
                    }
                    let _ = self.persist();
                    return false;
                }
                if self.contacts.outgoing.remove(&sender).is_some() {
                    self.contacts.incoming.remove(&sender);
                    self.contacts.dismissed.remove(&sender);
                    self.insert_friend(&sender, None, at);
                    self.push_transport_config();
                    self.publish_grant(&sender);
                    self.reconcile(at);
                    let _ = self.persist();
                    return true;
                }
                if !self.can_accept_incoming(&sender, at) {
                    let _ = self.persist();
                    return false;
                }
                self.contacts.incoming.insert(
                    sender.clone(),
                    IncomingRequest {
                        received_at: at,
                        grant: None,
                    },
                );
                record(&mut self.contacts.arrivals, &sender, at);
                self.reconcile(at);
                let _ = self.persist();
                true
            }
            FriendSignal::PresenceGrant {
                channel_pk,
                read_sk,
                epoch,
            } => {
                let grant = FriendPresenceGrant {
                    pubkey: sender.clone(),
                    channel_pk,
                    read_sk,
                    epoch,
                };
                if !grant.is_valid() {
                    return false;
                }
                if let Some(friend) = self.contacts.friends.get_mut(&sender) {
                    if let Some(prev) = &friend.grant
                        && (grant.epoch < prev.epoch
                            || (grant.epoch == prev.epoch && grant.channel_pk != prev.channel_pk))
                    {
                        return false;
                    }
                    friend.grant = Some(grant);
                    let ch = self.contacts.ensure_channel(at);
                    let needs = self
                        .contacts
                        .friends
                        .get(&sender)
                        .is_some_and(|f| f.granted_epoch != Some(ch.epoch));
                    self.push_transport_config();
                    if needs {
                        self.publish_grant(&sender);
                    }
                    let _ = self.persist();
                    return true;
                }
                if self.contacts.outgoing.remove(&sender).is_some() {
                    self.contacts.incoming.remove(&sender);
                    self.contacts.dismissed.remove(&sender);
                    self.insert_friend(&sender, Some(grant), at);
                    self.push_transport_config();
                    self.publish_grant(&sender);
                    self.reconcile(at);
                    let _ = self.persist();
                    return true;
                }
                if let Some(existing) = self.contacts.incoming.get_mut(&sender) {
                    if existing
                        .grant
                        .as_ref()
                        .is_none_or(|g| grant.epoch > g.epoch)
                    {
                        existing.grant = Some(grant);
                        let _ = self.persist();
                    }
                    return false;
                }
                if !self.can_accept_incoming(&sender, at) {
                    let _ = self.persist();
                    return false;
                }
                self.contacts.incoming.insert(
                    sender.clone(),
                    IncomingRequest {
                        received_at: at,
                        grant: Some(grant),
                    },
                );
                record(&mut self.contacts.arrivals, &sender, at);
                self.reconcile(at);
                let _ = self.persist();
                true
            }
        }
    }

    fn can_accept_incoming(&self, sender: &str, at: u64) -> bool {
        if !self.eligible_for_request(sender, at) {
            return false;
        }
        if self.contacts.incoming.contains_key(sender)
            || self.contacts.incoming.len() >= REQUEST_LIMIT
            || recent(&self.contacts.arrivals, sender, at)
        {
            return false;
        }
        let hourly = self
            .contacts
            .arrivals
            .values()
            .filter(|&&t| at.saturating_sub(t) < 3600)
            .count();
        hourly < REQUEST_LIMIT
    }

    fn receive(&mut self, key: &str, id: &str, text: &str, from_lan: bool, at: u64) -> bool {
        let lan_allowed = from_lan
            && self.lan_enabled
            && self.show_on_lan
            && !recent(&self.contacts.dismissed, key, at);
        if key == self.owner
            || !valid_key(key)
            || text.is_empty()
            || (!self.is_friend(key) && !lan_allowed)
        {
            return false;
        }
        if self.seen.iter().any(|(pk, m)| pk == key && m == id) {
            return true;
        }
        if self
            .threads
            .iter()
            .any(|t| t.key == key && t.updated == at && t.burst >= 6)
        {
            return false;
        }
        let notify = self.active.as_deref() != Some(key);
        let is_request = self.contacts.incoming.contains_key(key);
        let Some(row) = self.thread(key, is_request, at) else {
            return false;
        };
        row.burst = if row.updated == at {
            row.burst.saturating_add(1)
        } else {
            1
        };
        row.updated = at;
        row.online = true;
        if from_lan {
            row.lan = true;
        }
        if row.status == "Offline" {
            row.status = if from_lan && !row.friend {
                "Local network".into()
            } else {
                "Online".into()
            };
        }
        if notify {
            row.unread = (row.unread + 1).min(99);
        }
        row.append(Message {
            mine: false,
            text: text.into(),
            id: id.into(),
            delivered: true,
            failed: false,
            created_at: now_ms(),
        });
        if notify && !self.quiet {
            self.incoming_alert = Some(key.to_owned());
        }
        if self.seen.len() >= 256 {
            self.seen.pop_front();
        }
        self.seen.push_back((key.into(), id.into()));
        true
    }

    pub fn decide(&mut self, key: &str, accept: bool) -> Result<()> {
        let at = now();
        let req = self
            .contacts
            .incoming
            .remove(key)
            .context("Request expired")?;
        if accept {
            self.contacts.dismissed.remove(key);
            self.contacts.outgoing.remove(key);
            self.insert_friend(key, req.grant, at);
            self.push_transport_config();
            self.publish_grant(key);
        } else {
            record(&mut self.contacts.dismissed, key, at);
        }
        self.reconcile(at);
        self.persist()
    }

    pub fn send(&mut self, key: &str, text: &str) -> Result<()> {
        let value = transport::clean(text);
        ensure!(
            !value.is_empty() && value.len() <= 1024 && !value.to_lowercase().contains("nsec1"),
            "Enter a short message without private keys."
        );
        ensure!(self.online_mode, "Switch to Online to send messages.");
        let at = now();
        let on_lan = self.lan_enabled && self.is_lan_online(key, at);
        ensure!(
            self.is_friend(key) || on_lan,
            "Add this player as a friend first."
        );
        ensure!(
            self.is_friend(key) || self.show_on_lan,
            "Turn on Visible on local network to message nearby players, or add them as a friend."
        );
        ensure!(
            on_lan
                || self
                    .threads
                    .iter()
                    .any(|t| t.key == key && t.online && !t.request),
            "Player is offline"
        );
        let id = format!("{:016x}", rand::random::<u64>());
        ensure!(transport::fits(&id, &value), "Please shorten the message.");
        let link = self.link.as_ref().context("Sign in first.")?;
        link.send
            .try_send(transport::Send::Text(key.into(), id.clone(), value.clone()))
            .map_err(|_| anyhow::anyhow!("Try sending again later."))?;
        let is_request = self.contacts.incoming.contains_key(key);
        if let Some(row) = self.thread(key, is_request, at) {
            row.append(Message {
                mine: true,
                text: value,
                id,
                delivered: false,
                failed: false,
                created_at: now_ms(),
            });
        }
        Ok(())
    }

    pub fn poll(&mut self) -> bool {
        use transport::Update;
        if self.link.is_none() {
            return false;
        }
        let at = now();
        let mut changed = false;
        if at.saturating_sub(self.last_expire) >= 30 {
            self.last_expire = at;
            let before_online: HashSet<String> = self
                .threads
                .iter()
                .filter(|t| t.online)
                .map(|t| t.key.clone())
                .collect();
            let before_lan = self.lan_peers.clone();
            self.reconcile(at);
            self.flush_pending_grants();
            let after_online: HashSet<String> = self
                .threads
                .iter()
                .filter(|t| t.online)
                .map(|t| t.key.clone())
                .collect();
            changed = before_online != after_online || before_lan != self.lan_peers;
        }
        for _ in 0..128 {
            let result = self.link.as_mut().unwrap().events.try_recv();
            let update = match result {
                Ok(v) => v,
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(_) => {
                    self.relay_online = false;
                    self.lan_advertising = false;
                    self.connected = false;
                    if self.keys.is_some() {
                        self.error = Some("Connection stopped. Switch status to retry.".into());
                    }
                    self.link = None;
                    return true;
                }
            };
            match update {
                Update::Online(online) => {
                    changed = true;
                    self.relay_online = online && self.online_mode;
                    self.update_connected();
                    if self.online_mode && !self.relay_online && !self.lan_advertising {
                        self.error = Some("Couldn’t update online status. Retrying…".into());
                    }
                }
                Update::LanAdvertising(active) => {
                    if self.lan_advertising != active {
                        self.lan_advertising = active;
                        self.update_connected();
                        changed = true;
                    }
                }
                Update::LanPeers(peers) => {
                    let prev_lan = self.lan_peers.clone();
                    let prev_threads: Vec<(String, String, bool, bool)> = self
                        .threads
                        .iter()
                        .map(|t| (t.key.clone(), t.name.clone(), t.online, t.lan))
                        .collect();
                    self.lan_discovered = peers
                        .into_iter()
                        .filter(|p| p.pubkey != self.owner && p.expires_at > at)
                        .map(|p| (p.pubkey.clone(), p))
                        .collect();
                    self.reconcile(at);
                    let next_threads: Vec<(String, String, bool, bool)> = self
                        .threads
                        .iter()
                        .map(|t| (t.key.clone(), t.name.clone(), t.online, t.lan))
                        .collect();
                    if prev_lan != self.lan_peers || prev_threads != next_threads {
                        changed = true;
                    }
                }
                Update::LanFriends(keys) => {
                    let filtered: HashSet<String> = keys
                        .into_iter()
                        .filter(|k| k != &self.owner && self.is_friend(k))
                        .collect();
                    if self.lan_friends != filtered {
                        self.lan_friends = filtered;
                        self.reconcile(at);
                        changed = true;
                    }
                }
                Update::Presence(results) => {
                    for item in results {
                        match item {
                            DecryptedPresenceResult::Presence(p) => {
                                if !self.is_friend(&p.pubkey) || p.expires_at <= at {
                                    continue;
                                }
                                if self
                                    .cleared_at
                                    .get(&p.pubkey)
                                    .is_some_and(|&c| p.updated_at < c)
                                {
                                    continue;
                                }
                                if self
                                    .presence
                                    .get(&p.pubkey)
                                    .is_none_or(|prev| p.updated_at >= prev.updated_at)
                                {
                                    self.presence.insert(p.pubkey.clone(), p);
                                    changed = true;
                                }
                            }
                            DecryptedPresenceResult::Clear { pubkey, updated_at } => {
                                let prev = self.cleared_at.get(&pubkey).copied().unwrap_or(0);
                                if updated_at > prev {
                                    self.cleared_at.insert(pubkey.clone(), updated_at);
                                }
                                if self
                                    .presence
                                    .get(&pubkey)
                                    .is_some_and(|p| p.updated_at <= updated_at)
                                {
                                    self.presence.remove(&pubkey);
                                    changed = true;
                                }
                            }
                        }
                    }
                    if changed {
                        self.reconcile(at);
                    }
                }
                Update::Wrap(opened) => {
                    changed |= self.apply_wrap(opened, at);
                }
                Update::Message {
                    key,
                    id,
                    text,
                    from_lan,
                } => {
                    let duplicate = self.seen.iter().any(|(pk, m)| pk == &key && m == &id);
                    if self.receive(&key, &id, &text, from_lan, at) {
                        changed |= !duplicate;
                        let _ = self
                            .link
                            .as_ref()
                            .unwrap()
                            .send
                            .try_send(transport::Send::Ack(key, id));
                    }
                }
                Update::Delivery(key, id, delivered) => {
                    if let Some(row) = self.threads.iter_mut().find(|t| t.key == key)
                        && let Some(msg) = row.messages.iter_mut().find(|m| m.mine && m.id == id)
                    {
                        msg.delivered = delivered;
                        msg.failed = !delivered;
                        changed = true;
                    }
                }
            }
        }
        changed
    }
}

impl Thread {
    fn append(&mut self, message: Message) {
        if self.messages.len() >= 80 {
            self.messages.remove(0);
        }
        self.messages.push(message);
    }
}

impl Settings {
    pub fn social_command(&mut self, input: &str) -> Result<serde_json::Value> {
        let changed = self.friends.poll();
        if input == "poll" && !changed {
            return Ok(serde_json::Value::Null);
        }
        match input {
            "read" | "poll" => {}
            "browse:on" => self.friends.set_browsing(true),
            "browse:off" => self.friends.set_browsing(false),
            "lan:refresh" => self.friends.refresh_lan(),
            "presence" | "presence:online" | "presence:invisible" | "lan_presence" | "requests"
            | "messages" | "requests:everyone" | "requests:recent" | "requests:off" => {
                self.apply(input)?
            }
            _ if input.starts_with("played:") => {
                if !self.friends.owner.is_empty() && self.prefs.requests != Requests::Off {
                    let keys: Vec<String> = serde_json::from_str(&input[7..])?;
                    self.friends
                        .note_players(keys.iter().map(String::as_str), now());
                }
                if !changed {
                    return Ok(serde_json::Value::Null);
                }
            }
            _ if input.starts_with("focus:") => {
                self.friends.focus((input.len() > 6).then_some(&input[6..]))
            }
            _ if input.starts_with("friend:add:") => self.friends.add_friend(&input[11..])?,
            _ if input.starts_with("friend:accept:") => self.friends.decide(&input[14..], true)?,
            _ if input.starts_with("friend:decline:") => {
                self.friends.decide(&input[15..], false)?
            }
            _ if input.starts_with("friend:cancel:") => {
                self.friends.cancel_request(&input[14..])?
            }
            _ if input.starts_with("friend:remove:") => self.friends.remove_friend(&input[14..])?,
            _ if input.starts_with("accept:") => self.friends.decide(&input[7..], true)?,
            _ if input.starts_with("decline:") => self.friends.decide(&input[8..], false)?,
            _ if input.starts_with("send:") => {
                let (key, text) = input[5..].split_once(':').context("Missing recipient")?;
                let text: String = serde_json::from_str(text)?;
                self.friends.send(key, &text)?;
            }
            _ => bail!("Unknown friends action"),
        }
        Ok(serde_json::json!({
            "threads": self.friends.threads,
            "lan_peers": self.friends.lan_peers,
            "connected": self.friends.connected,
            "online": self.prefs.show_presence,
            "lan_enabled": self.friends.lan_enabled(),
            "lan_visible": self.friends.lan_visible(),
            "signed_in": self.friends.signed_in(),
            "requests": self.prefs.requests,
            "notify": !self.prefs.disable_message_notices,
            "incoming": self.friends.incoming_alert.take(),
            "error": self.friends.error,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person() -> String {
        Keys::generate().public_key().to_hex()
    }

    fn req_wrap(sender: &str, id: &str, at: u64) -> OpenedFriendWrap {
        OpenedFriendWrap {
            wrap_id: id.into(),
            sender: sender.into(),
            created_at: at,
            signal: FriendSignal::FriendRequest,
        }
    }

    #[test]
    fn friend_requests_enforce_policy_decline_mute_and_crossed_auto_accept() {
        let mut inbox = Friends {
            owner: person(),
            policy: Requests::Recent,
            ..Default::default()
        };
        let other = person();
        let at = now();
        assert!(!inbox.apply_wrap(req_wrap(&other, "w1", at), at));
        inbox.note_players([other.as_str()].into_iter(), at - WEEK);
        assert!(!inbox.apply_wrap(req_wrap(&other, "w2", at), at));
        inbox.note_players([other.as_str()].into_iter(), at);
        assert!(inbox.apply_wrap(req_wrap(&other, "w3", at), at));
        assert!(inbox.threads.iter().any(|t| t.key == other && t.request));
        inbox.decide(&other, false).unwrap();
        assert!(!inbox.apply_wrap(req_wrap(&other, "w4", at + 1), at + 1));
        assert!(inbox.threads.is_empty());

        // Crossed outgoing request promotes immediately to friends.
        let friend = person();
        inbox.add_friend(&friend).unwrap();
        assert!(!inbox.is_friend(&friend));
        assert!(inbox.apply_wrap(req_wrap(&friend, "w5", at + 2), at + 2));
        assert!(inbox.is_friend(&friend));
        assert!(inbox.threads.iter().any(|t| t.key == friend && !t.request));
    }

    #[test]
    fn removing_a_friend_rotates_the_channel_and_blocks_messages() {
        let mut inbox = Friends {
            owner: person(),
            policy: Requests::Everyone,
            ..Default::default()
        };
        let friend = person();
        let at = now();
        let initial = inbox.contacts.ensure_channel(at);
        assert!(inbox.apply_wrap(req_wrap(&friend, "w1", at), at));
        inbox.decide(&friend, true).unwrap();
        assert!(inbox.is_friend(&friend));
        assert!(inbox.receive(&friend, "m1", "hello", false, at));
        assert_eq!(inbox.incoming().as_deref(), Some(friend.as_str()));

        inbox.remove_friend(&friend).unwrap();
        assert!(!inbox.is_friend(&friend));
        let rotated = inbox.contacts.channel.as_ref().unwrap();
        assert_ne!(rotated.channel_pk, initial.channel_pk);
        assert!(rotated.epoch > initial.epoch);
        assert!(!inbox.receive(&friend, "m2", "blocked", false, at + 1));
    }

    #[test]
    fn local_friends_persist_per_account_without_public_lists_or_message_bodies() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        assert!(s.prefs.show_presence);
        assert_eq!(s.prefs.requests, Requests::Everyone);
        assert!(s.apply("presence").is_err());

        s.apply("create")?;
        let old = s.prefs.selected.clone().unwrap();
        let contact = person();
        assert!(s.friends.apply_wrap(req_wrap(&contact, "w1", now()), now()));
        s.friends.decide(&contact, true)?;
        assert!(
            s.friends
                .receive(&contact, "first", "private body", false, now())
        );
        assert!(s.friends.threads[0].messages[0].created_at > 0);
        let data = std::fs::read_to_string(s.friends.path.as_ref().unwrap())?;
        assert!(!data.contains("private body"));

        // Switching to Invisible keeps friend list intact.
        s.apply("presence:invisible")?;
        assert!(!s.prefs.show_presence);
        assert!(s.friends.is_friend(&contact));

        // Switching accounts isolates local friend lists.
        s.apply("create")?;
        assert!(!s.friends.is_friend(&contact));
        s.apply(&format!("select:{old}"))?;
        assert!(s.friends.is_friend(&contact));
        s.apply("requests:off")?;
        s.apply("messages")?;
        s.apply("joins")?;
        s.apply("signout")?;
        let p = Preferences::load(dir.path())?;
        assert!(p.disable_message_notices && p.disable_join_notices);
        assert_eq!(p.requests, Requests::Off);
        Ok(())
    }

    #[test]
    fn lan_peers_track_relations_friend_status_and_names() {
        let mut inbox = Friends {
            owner: person(),
            policy: Requests::Everyone,
            lan_enabled: true,
            show_on_lan: true,
            ..Default::default()
        };
        let peer_a = person();
        let peer_b = person();
        let at = now();
        inbox.lan_discovered.insert(
            peer_a.clone(),
            transport::DiscoveredLanPeer {
                pubkey: peer_a.clone(),
                name: "Maya".into(),
                expires_at: at + 120,
            },
        );
        inbox.lan_discovered.insert(
            peer_b.clone(),
            transport::DiscoveredLanPeer {
                pubkey: peer_b.clone(),
                name: "Leo".into(),
                expires_at: at + 120,
            },
        );
        inbox.reconcile(at);
        assert_eq!(inbox.lan_peers.len(), 2);
        assert_eq!(inbox.lan_peers[0].name, "Leo");
        assert_eq!(inbox.lan_peers[0].relation, "none");
        assert_eq!(inbox.lan_peers[1].name, "Maya");
        assert_eq!(inbox.lan_peers[1].relation, "none");

        // Non-friend on LAN appears in threads as online and can exchange direct messages.
        assert!(inbox.threads.iter().any(|t| {
            t.key == peer_a && !t.friend && !t.request && t.lan && t.online && t.name == "Maya"
        }));
        assert!(inbox.receive(&peer_a, "lan-m1", "hey on lan", true, at));
        assert_eq!(inbox.incoming().as_deref(), Some(peer_a.as_str()));
        // Turning off LAN visibility rejects unsolicited non-friend LAN messages both ways.
        inbox.show_on_lan = false;
        assert!(!inbox.receive(&peer_b, "lan-m2", "blocked", true, at));
        inbox.online_mode = true;
        let send_err = inbox.send(&peer_b, "blocked").unwrap_err().to_string();
        assert!(send_err.contains("Visible on local network"), "{send_err}");
        inbox.online_mode = false;
        inbox.show_on_lan = true;

        // Sending an outgoing friend request updates LAN relation immediately.
        inbox.add_friend(&peer_a).unwrap();
        assert_eq!(
            inbox
                .lan_peers
                .iter()
                .find(|p| p.key == peer_a)
                .map(|p| p.relation.as_str()),
            Some("outgoing")
        );

        // Canceling returns relation to "none".
        inbox.cancel_request(&peer_a).unwrap();
        assert_eq!(
            inbox
                .lan_peers
                .iter()
                .find(|p| p.key == peer_a)
                .map(|p| p.relation.as_str()),
            Some("none")
        );

        // Incoming request from a LAN peer marks the request thread as `lan: true` with verified name.
        assert!(inbox.apply_wrap(req_wrap(&peer_a, "lan-req", at), at));
        let req_row = inbox.threads.iter().find(|t| t.key == peer_a).unwrap();
        assert!(req_row.request && req_row.lan);
        assert_eq!(req_row.name, "Maya");
        assert_eq!(
            inbox
                .lan_peers
                .iter()
                .find(|p| p.key == peer_a)
                .map(|p| p.relation.as_str()),
            Some("incoming")
        );

        // Accepting promotes to an online LAN friend even without relay presence.
        inbox.decide(&peer_a, true).unwrap();
        let friend_row = inbox.threads.iter().find(|t| t.key == peer_a).unwrap();
        assert!(!friend_row.request && friend_row.online && friend_row.lan);
        assert_eq!(friend_row.name, "Maya");
        assert_eq!(
            inbox
                .lan_peers
                .iter()
                .find(|p| p.key == peer_a)
                .map(|p| p.relation.as_str()),
            Some("friend")
        );

        // Even if a friend isn't publicly advertising in `lan_discovered`, a verified LAN
        // transport / LAN pubsub presence still marks their friend row with `lan: true`.
        inbox.lan_discovered.remove(&peer_a);
        inbox.lan_friends.insert(peer_a.clone());
        inbox.reconcile(at);
        let friend_row = inbox.threads.iter().find(|t| t.key == peer_a).unwrap();
        assert!(friend_row.friend && friend_row.online && friend_row.lan);

        // Leaving LAN clears `lan: false` cleanly.
        inbox.lan_friends.clear();
        inbox.reconcile(at);
        let friend_row = inbox.threads.iter().find(|t| t.key == peer_a).unwrap();
        assert!(friend_row.friend && !friend_row.lan);
    }

    #[test]
    fn guest_lan_browsing_runs_only_while_open_and_peers_enabled() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        assert!(!s.friends.signed_in());
        assert!(!s.friends.active_transport());
        assert!(s.friends.lan_enabled());

        // Opening Friends starts a browse-only transport even as a guest.
        let opened = s.social_command("browse:on")?;
        assert_eq!(opened["signed_in"], false);
        assert_eq!(opened["lan_enabled"], true);
        assert!(s.friends.active_transport());
        assert!(!s.friends.enabled());

        // Disabling peers shuts down LAN browsing immediately.
        s.apply("peers")?;
        assert!(!s.friends.lan_enabled());
        assert!(!s.friends.active_transport());

        // Re-enabling peers while still open resumes guest browsing; closing stops it.
        s.apply("peers")?;
        assert!(s.friends.active_transport());
        s.social_command("browse:off")?;
        assert!(!s.friends.active_transport());
        Ok(())
    }

    #[test]
    #[ignore = "requires multicast on a LAN interface"]
    fn offline_lan_friends_discover_add_accept_chat_and_hide() -> Result<()> {
        use std::time::{Duration, Instant};

        fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
            let start = Instant::now();
            while !f() {
                assert!(
                    start.elapsed() < Duration::from_secs(20),
                    "timed out waiting for {what}"
                );
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        if std::env::var_os("IRIS_GAMES_TEST_LAN").is_none() {
            let scope = format!("friends-lan-test-{:016x}", rand::random::<u64>());
            let start = |role: &str| -> Result<_> {
                Ok(std::process::Command::new(std::env::current_exe()?)
                    .args([
                        "--exact",
                        "friends::tests::offline_lan_friends_discover_add_accept_chat_and_hide",
                        "--ignored",
                        "--nocapture",
                    ])
                    .env("IRIS_GAMES_TEST_LAN", &scope)
                    .env("IRIS_GAMES_TEST_ROLE", role)
                    .spawn()?)
            };
            let mut alice = start("alice")?;
            let bob = start("bob")?.wait()?;
            if !bob.success() {
                let _ = alice.kill();
            }
            let alice = alice.wait()?;
            ensure!(alice.success() && bob.success(), "alice {alice}, bob {bob}");
            return Ok(());
        }

        let role = std::env::var("IRIS_GAMES_TEST_ROLE")?;
        let dir = tempfile::tempdir()?;
        let mut settings = Settings::open(dir.path(), true)?;
        settings.apply("create")?;
        settings.friends.set_browsing(true);

        if role == "alice" {
            // Wait to discover Bob on LAN, then chat directly WITHOUT adding as friend first.
            wait_until("alice sees bob on LAN", || {
                settings.friends.poll();
                !settings.friends.lan_peers.is_empty()
            });
            let bob_key = settings.friends.lan_peers[0].key.clone();
            settings.friends.send(&bob_key, "hello over lan")?;
            wait_until(
                "alice receives delivery ack and bob reply before friend",
                || {
                    settings.friends.poll();
                    settings.friends.threads.iter().any(|t| {
                        t.key == bob_key
                            && !t.friend
                            && t.messages.iter().any(|m| m.mine && m.delivered)
                            && t.messages
                                .iter()
                                .any(|m| !m.mine && m.text == "hi back on lan")
                    })
                },
            );
            // Now optionally add Bob as a permanent friend via standard NIP-59 wrap over LAN pubsub.
            settings.friends.add_friend(&bob_key)?;
            wait_until("alice sees bob promoted to permanent friend", || {
                settings.friends.poll();
                settings
                    .friends
                    .threads
                    .iter()
                    .any(|t| t.key == bob_key && t.friend && !t.request && t.online && t.lan)
            });
            // Turn off LAN visibility; keep process alive briefly so pubsub clear reaches Bob.
            settings.apply("lan_presence")?;
            std::thread::sleep(Duration::from_millis(1200));
        } else {
            assert_eq!(role, "bob");
            // Receive Alice's direct LAN message before any friend request exists, and reply.
            wait_until("bob receives direct LAN message from non-friend", || {
                settings.friends.poll();
                settings.friends.threads.iter().any(|t| {
                    !t.friend
                        && t.lan
                        && t.messages
                            .iter()
                            .any(|m| !m.mine && m.text == "hello over lan")
                })
            });
            let alice_key = settings
                .friends
                .threads
                .iter()
                .find(|t| t.messages.iter().any(|m| m.text == "hello over lan"))
                .unwrap()
                .key
                .clone();
            settings.friends.send(&alice_key, "hi back on lan")?;
            // Accept Alice's optional NIP-59 friend request over LAN pubsub.
            wait_until(
                "bob receives alice NIP-59 friend request over LAN pubsub",
                || {
                    settings.friends.poll();
                    settings
                        .friends
                        .threads
                        .iter()
                        .any(|t| t.key == alice_key && t.request && t.lan)
                },
            );
            settings.friends.decide(&alice_key, true)?;
            wait_until("bob sees alice leave LAN after hiding", || {
                settings.friends.poll();
                !settings
                    .friends
                    .lan_peers
                    .iter()
                    .any(|p| p.key == alice_key)
            });
        }
        Ok(())
    }
}
