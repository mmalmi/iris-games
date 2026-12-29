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

#[derive(Serialize)]
pub struct Thread {
    pub key: String,
    pub name: String,
    pub online: bool,
    pub status: String,
    pub request: bool,
    pub unread: usize,
    pub messages: Vec<Message>,
    #[serde(skip)]
    updated: u64,
    #[serde(skip)]
    burst: u8,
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
    pub connected: bool,
    pub threads: Vec<Thread>,
    pub error: Option<String>,
    active: Option<String>,
    presence: HashMap<String, DecryptedPresence>,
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
        *self = Self {
            owner: std::mem::take(&mut self.owner),
            path: self.path.take(),
            contacts: std::mem::take(&mut self.contacts),
            ..Default::default()
        };
    }

    pub(crate) fn set_online(&mut self, online: bool) {
        self.online_mode = online;
        if !online {
            self.connected = false;
        }
        self.push_transport_config();
    }

    pub(crate) fn set_account(&mut self, owner: PublicKey, root: &Path) {
        self.owner = owner.to_hex();
        self.keys = None;
        self.link = None;
        self.connected = false;
        self.presence.clear();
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
        let channel = self.contacts.ensure_channel(at);
        let _ = self.persist();
        self.online_mode = online;
        self.keys = Some(keys.clone());
        let initial = transport::TransportConfig {
            online,
            channel,
            grants: self.contacts.grants(),
        };
        self.link = Some(transport::start(keys, initial)?);
        self.flush_pending_grants();
        self.reconcile(at);
        Ok(())
    }

    fn push_transport_config(&self) {
        if let Some(link) = &self.link
            && let Some(ch) = self.contacts.channel.as_ref().filter(|c| c.is_valid())
        {
            link.config.send_replace(transport::TransportConfig {
                online: self.online_mode,
                channel: ch.clone(),
                grants: self.contacts.grants(),
            });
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
        if self.policy != prefs.requests {
            self.policy = prefs.requests;
            self.prune_incoming_by_policy(now());
            self.reconcile(now());
            let _ = self.persist();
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
        self.link.is_some()
    }

    pub fn online_mode(&self) -> bool {
        self.online_mode
    }

    fn is_friend(&self, key: &str) -> bool {
        self.contacts.friends.contains_key(key)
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

    fn status_text(&self, key: &str, at: u64) -> (bool, String) {
        let Some(p) = self.presence.get(key).filter(|p| p.expires_at > at) else {
            return (false, "Offline".into());
        };
        if p.status == "playing"
            && let Some(game) = &p.game_name
        {
            return (true, format!("Playing {game}"));
        }
        (true, "Online".into())
    }

    fn reconcile(&mut self, at: u64) {
        self.contacts.prune(at);
        self.presence.retain(|pk, p| {
            p.expires_at > at && self.contacts.friends.contains_key(pk)
        });
        let mut rows = std::mem::take(&mut self.threads);
        rows.retain_mut(|row| {
            if self.is_friend(&row.key) {
                row.request = false;
                let (online, status) = self.status_text(&row.key, at);
                row.online = online;
                row.status = status;
                return true;
            }
            if self.contacts.incoming.contains_key(&row.key) {
                row.request = true;
                row.online = false;
                row.status = "Friend request".into();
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
        if self
            .incoming_alert
            .as_ref()
            .is_some_and(|key| !self.is_friend(key))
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
        let (online, status) = if request {
            (false, "Friend request".into())
        } else {
            self.status_text(key, at)
        };
        self.threads.push(Thread {
            key: key.to_owned(),
            name: crate::names::fallback(pk),
            online,
            status,
            request,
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
            && link.send.try_send(transport::Send::PublishWrap(wrap)).is_ok()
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
                    if existing.grant.as_ref().is_none_or(|g| grant.epoch > g.epoch) {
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

    fn receive(&mut self, key: &str, id: &str, text: &str, at: u64) -> bool {
        if key == self.owner || !valid_key(key) || text.is_empty() || !self.is_friend(key) {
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
        let Some(row) = self.thread(key, false, at) else {
            return false;
        };
        row.request = false;
        row.burst = if row.updated == at {
            row.burst.saturating_add(1)
        } else {
            1
        };
        row.updated = at;
        row.online = true;
        if row.status == "Offline" {
            row.status = "Online".into();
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
        ensure!(self.is_friend(key), "Add this player as a friend first.");
        ensure!(
            self.threads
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
        if let Some(row) = self.thread(key, false, now()) {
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
            self.reconcile(at);
            let after_online: HashSet<String> = self
                .threads
                .iter()
                .filter(|t| t.online)
                .map(|t| t.key.clone())
                .collect();
            changed = before_online != after_online;
        }
        for _ in 0..32 {
            let result = self.link.as_mut().unwrap().events.try_recv();
            let update = match result {
                Ok(v) => v,
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(_) => {
                    self.connected = false;
                    self.error = Some("Connection stopped. Switch status to retry.".into());
                    self.link = None;
                    return true;
                }
            };
            match update {
                Update::Online(online) => {
                    changed = true;
                    self.connected = online && self.online_mode;
                    self.error = (self.online_mode && !online)
                        .then(|| "Couldn’t update online status. Retrying…".into());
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
                Update::Message(key, id, value) => {
                    let duplicate = self.seen.iter().any(|(pk, m)| pk == &key && m == &id);
                    if self.receive(&key, &id, &value, at) {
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
            "presence"
            | "presence:online"
            | "presence:invisible"
            | "requests"
            | "messages"
            | "requests:everyone"
            | "requests:recent"
            | "requests:off" => self.apply(input)?,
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
            _ if input.starts_with("friend:remove:") => {
                self.friends.remove_friend(&input[14..])?
            }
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
            "connected": self.friends.connected,
            "online": self.prefs.show_presence,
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
        assert!(inbox.receive(&friend, "m1", "hello", at));
        assert_eq!(inbox.incoming().as_deref(), Some(friend.as_str()));

        inbox.remove_friend(&friend).unwrap();
        assert!(!inbox.is_friend(&friend));
        let rotated = inbox.contacts.channel.as_ref().unwrap();
        assert_ne!(rotated.channel_pk, initial.channel_pk);
        assert!(rotated.epoch > initial.epoch);
        assert!(!inbox.receive(&friend, "m2", "blocked", at + 1));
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
        assert!(s.friends.receive(&contact, "first", "private body", now()));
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
}
