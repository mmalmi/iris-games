//! Opt-in desktop and mobile messaging. Public presence binds a temporary FIPS
//! address to an account. Message content travels only over the encrypted link.
use crate::{
    net::PeerInfo,
    settings::{Preferences, Settings},
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{Keys, PublicKey, Timestamp};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};
use tokio::sync::{mpsc, watch};

mod transport;

const WEEK: u64 = 7 * 24 * 3600;
const REQUEST_LIMIT: usize = 10;
const MAX_THREADS: usize = 64;
const MAX_CONTACTS: usize = 256;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Requests {
    Friends,
    #[default]
    Recent,
    Everyone,
}
impl Requests {
    pub fn label(self) -> &'static str {
        match self {
            Self::Friends => "Friends only",
            Self::Recent => "Recent players",
            Self::Everyone => "Everyone",
        }
    }
    pub fn next(self) -> Self {
        match self {
            Self::Friends => Self::Recent,
            Self::Recent => Self::Everyone,
            Self::Everyone => Self::Friends,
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
    pub request: bool,
    pub unread: usize,
    pub messages: Vec<Message>,
    #[serde(skip)]
    updated: u64,
    #[serde(skip)]
    burst: u8,
}

#[derive(Default, Serialize, Deserialize)]
struct Contacts {
    played: BTreeMap<String, u64>,
    accepted: BTreeMap<String, u64>,
    dismissed: BTreeMap<String, u64>,
    requested: BTreeMap<String, u64>,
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
        for map in [&mut self.played, &mut self.dismissed, &mut self.requested] {
            map.retain(|_, at| *at <= now && now - *at < WEEK);
        }
    }
}

struct Link {
    send: mpsc::Sender<transport::Send>,
    events: mpsc::Receiver<transport::Update>,
    targets: watch::Sender<Vec<String>>,
}
#[derive(Default)]
pub struct Friends {
    owner: String,
    link: Option<Link>,
    pub connected: bool,
    pub threads: Vec<Thread>,
    pub error: Option<String>,
    active: Option<String>,
    follows: HashSet<String>,
    online: HashSet<String>,
    path: Option<PathBuf>,
    contacts: Contacts,
    policy: Requests,
    quiet: bool,
    incoming: Option<String>,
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
    pub(crate) fn go_offline(&mut self) {
        *self = Self {
            owner: std::mem::take(&mut self.owner),
            path: self.path.take(),
            contacts: std::mem::take(&mut self.contacts),
            ..Default::default()
        };
    }

    pub(crate) fn set_account(&mut self, owner: PublicKey, root: &Path) {
        self.owner = owner.to_hex();
        if !cfg!(target_os = "android") {
            let path = root.join(format!("contacts-{}.json", self.owner));
            if let Ok(file) = std::fs::File::open(&path)
                && file.metadata().is_ok_and(|m| m.len() < 100_000)
            {
                self.contacts = serde_json::from_reader(file).unwrap_or_default();
            }
            self.contacts.prune(now());
            self.path = Some(path);
        }
    }

    pub(crate) fn start(&mut self, keys: Keys) -> Result<()> {
        ensure!(keys.public_key().to_hex() == self.owner, "Profile changed");
        self.link = Some(transport::start(keys)?);
        self.refresh_targets();
        Ok(())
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

    fn refresh_targets(&self) {
        if let Some(link) = &self.link {
            if self.policy == Requests::Friends {
                link.targets.send_replace(Vec::new());
                return;
            }
            let keys = self
                .contacts
                .accepted
                .keys()
                .chain(self.contacts.played.keys())
                .filter(|key| !self.contacts.dismissed.contains_key(*key))
                .take(MAX_CONTACTS)
                .cloned()
                .collect();
            link.targets.send_replace(keys);
        }
    }

    pub fn configure(&mut self, prefs: &Preferences) {
        self.quiet = prefs.disable_message_notices;
        if self.quiet {
            self.incoming = None;
        }
        if self.policy != prefs.requests {
            self.policy = prefs.requests;
            self.reconcile(now());
            self.refresh_targets();
        }
    }
    pub fn played_with(&mut self, peers: &[PeerInfo]) {
        if !self.owner.is_empty() && self.policy != Requests::Friends {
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
            self.refresh_targets();
            let _ = self.persist();
        }
    }

    pub fn incoming(&mut self) -> Option<String> {
        self.incoming.take()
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

    fn trusted(&self, key: &str) -> bool {
        self.follows.contains(key)
            || (self.policy != Requests::Friends && self.contacts.accepted.contains_key(key))
    }
    fn eligible(&self, key: &str, at: u64) -> bool {
        !recent(&self.contacts.dismissed, key, at)
            && match self.policy {
                Requests::Friends => false,
                Requests::Recent => recent(&self.contacts.played, key, at),
                Requests::Everyone => true,
            }
    }

    fn reconcile(&mut self, at: u64) {
        self.contacts.prune(at);
        let mut rows = std::mem::take(&mut self.threads);
        rows.retain_mut(|row| {
            row.online = self.online.contains(&row.key);
            if self.trusted(&row.key) {
                row.request = false;
                return row.online || !row.messages.is_empty();
            }
            self.eligible(&row.key, at)
                && if row.request {
                    at.saturating_sub(row.updated) < WEEK
                } else {
                    row.messages.is_empty()
                        && row.online
                        && recent(&self.contacts.played, &row.key, at)
                }
        });
        self.threads = rows;
        let mut available: Vec<_> = self
            .online
            .iter()
            .filter(|key| {
                self.trusted(key)
                    || recent(&self.contacts.played, key, at) && self.eligible(key, at)
            })
            .cloned()
            .collect();
        available.sort_unstable();
        for key in available {
            if self.threads.len() >= MAX_THREADS {
                break;
            }
            self.thread(&key, false, at);
        }
        if self.incoming.as_ref().is_some_and(|key| !self.trusted(key)) {
            self.incoming = None;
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
                .position(|t| t.messages.is_empty() && !t.request)?;
            self.threads.remove(index);
        }
        self.threads.push(Thread {
            key: key.to_owned(),
            name: crate::names::fallback(pk),
            online: self.online.contains(key),
            request,
            unread: 0,
            messages: Vec::new(),
            updated: at,
            burst: 0,
        });
        self.threads.last_mut()
    }

    fn receive(&mut self, key: &str, id: &str, text: &str, at: u64) -> bool {
        if key == self.owner || !valid_key(key) || text.is_empty() {
            return false;
        }
        let request = !self.trusted(key);
        if self.seen.iter().any(|(pk, m)| pk == key && m == id) {
            return !request || self.threads.iter().any(|t| t.key == key && t.request);
        }
        if !request
            && self
                .threads
                .iter()
                .any(|t| t.key == key && t.updated == at && t.burst >= 6)
        {
            return false;
        }
        if request
            && (!self.eligible(key, at)
                || recent(&self.contacts.requested, key, at)
                || self.threads.iter().filter(|row| row.request).count() >= REQUEST_LIMIT
                || self
                    .contacts
                    .requested
                    .values()
                    .filter(|&&t| at.saturating_sub(t) < 3600)
                    .count()
                    >= REQUEST_LIMIT)
        {
            return false;
        }
        self.online.insert(key.into());
        let notify = !request && self.active.as_deref() != Some(key);
        let Some(row) = self.thread(key, request, at) else {
            return false;
        };
        if row.request && !row.messages.is_empty() {
            return false;
        }
        row.request = request;
        row.burst = if row.updated == at {
            row.burst.saturating_add(1)
        } else {
            1
        };
        row.updated = at;
        row.online = true;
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
        if request {
            record(&mut self.contacts.requested, key, at);
            let _ = self.persist();
        }
        if notify && !self.quiet {
            self.incoming = Some(key.to_owned());
        }
        if self.seen.len() >= 256 {
            self.seen.pop_front();
        }
        self.seen.push_back((key.into(), id.into()));
        true
    }

    pub fn decide(&mut self, key: &str, accept: bool) -> Result<()> {
        let i = self
            .threads
            .iter()
            .position(|t| t.key == key && t.request)
            .context("Request expired")?;
        if accept {
            record(&mut self.contacts.accepted, key, now());
            self.threads[i].request = false;
        } else {
            record(&mut self.contacts.dismissed, key, now());
            self.threads.remove(i);
        }
        self.refresh_targets();
        self.persist()
    }

    pub fn send(&mut self, key: &str, text: &str) -> Result<()> {
        let value = transport::clean(text);
        ensure!(
            !value.is_empty() && value.len() <= 1024 && !value.to_lowercase().contains("nsec1"),
            "Enter a short message without private keys."
        );
        ensure!(
            self.threads
                .iter()
                .any(|t| t.key == key && t.online && !t.request),
            "Player is offline"
        );
        ensure!(
            self.trusted(key) || self.eligible(key, now()),
            "Message requests are disabled."
        );
        let id = format!("{:016x}", rand::random::<u64>());
        ensure!(transport::fits(&id, &value), "Please shorten the message.");
        let link = self.link.as_ref().context("Go online first.")?;
        link.send
            .try_send(transport::Send::Text(key.into(), id.clone(), value.clone()))
            .map_err(|_| anyhow::anyhow!("Try sending again later."))?;
        if !self.trusted(key) {
            record(&mut self.contacts.accepted, key, now());
            let _ = self.persist();
        }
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
        if at.saturating_sub(self.last_expire) >= 60 {
            self.last_expire = at;
            let before = self.threads.len();
            self.reconcile(at);
            changed = before != self.threads.len();
        }
        for _ in 0..32 {
            let result = self.link.as_mut().unwrap().events.try_recv();
            let update = match result {
                Ok(v) => v,
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(_) => {
                    self.connected = false;
                    self.error = Some("Connection stopped. Toggle presence to retry.".into());
                    self.link = None;
                    return true;
                }
            };
            match update {
                Update::Online(online) => {
                    changed = true;
                    self.connected = online;
                    self.error = (!online).then(|| "Couldn’t publish presence. Retrying…".into());
                }
                Update::Contacts(follows, online) => {
                    changed = true;
                    self.follows = follows;
                    self.online = online;
                    self.reconcile(at);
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
            "presence" | "requests" | "messages" | "requests:friends" | "requests:recent"
            | "requests:everyone" => self.apply(input)?,
            _ if input.starts_with("played:") => {
                if !self.friends.owner.is_empty() && self.prefs.requests != Requests::Friends {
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
            _ if input.starts_with("accept:") => self.friends.decide(&input[7..], true)?,
            _ if input.starts_with("decline:") => self.friends.decide(&input[8..], false)?,
            _ if input.starts_with("send:") => {
                let (key, text) = input[5..].split_once(':').context("Missing recipient")?;
                let text: String = serde_json::from_str(text)?;
                self.friends.send(key, &text)?;
            }
            _ => bail!("Unknown friends action"),
        }
        Ok(
            serde_json::json!({"threads":self.friends.threads,"connected":self.friends.connected,"online":self.prefs.show_presence,"requests":self.prefs.requests,"notify":!self.prefs.disable_message_notices,"incoming":self.friends.incoming.take(),"error":self.friends.error}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn person() -> String {
        Keys::generate().public_key().to_hex()
    }

    #[test]
    fn only_a_recent_opponent_can_request_once_and_a_decline_mutes_replays() {
        let mut inbox = Friends::default();
        let other = person();
        let at = now();
        assert!(!inbox.receive(&other, "first", "stranger", at));
        inbox.note_players([other.as_str()].into_iter(), at - WEEK);
        assert!(!inbox.receive(&other, "second", "expired", at));
        inbox.note_players([other.as_str()].into_iter(), at);
        assert!(inbox.receive(&other, "third", "hello", at));
        assert!(inbox.receive(&other, "third", "hello", at));
        assert!(!inbox.receive(&other, "fourth", "spam", at));
        assert!(inbox.threads[0].request);
        assert_eq!(inbox.threads[0].messages.len(), 1);
        assert!(inbox.incoming().is_none());
        assert_eq!(inbox.threads[0].unread, 0);
        inbox.decide(&other, false).unwrap();
        assert!(!inbox.receive(&other, "third", "replayed", at + 1));
        assert!(!inbox.receive(&other, "fifth", "ignored", at + 1));
        assert!(inbox.threads.is_empty());
    }

    #[test]
    fn request_cap_rate_limit_and_expiry() {
        let mut inbox = Friends {
            policy: Requests::Everyone,
            ..Default::default()
        };
        let at = now();
        for _ in 0..REQUEST_LIMIT {
            assert!(inbox.receive(&person(), "one", "hello", at));
        }
        assert!(!inbox.receive(&person(), "one", "full", at + 3601));
        let key = inbox.threads[0].key.clone();
        inbox.decide(&key, false).unwrap();
        assert!(!inbox.receive(&person(), "one", "hourly cap", at + 1));
        assert!(inbox.receive(&person(), "one", "new", at + 3601));
        inbox.reconcile(at + WEEK);
        assert_eq!(inbox.threads.len(), 1);
        assert!(inbox.incoming().is_none());
    }

    #[test]
    fn trusted_alerts_follow_acceptance_focus_and_settings() {
        let mut inbox = Friends {
            policy: Requests::Everyone,
            ..Default::default()
        };
        let at = now();
        let key = person();
        assert!(inbox.receive(&key, "one", "hello", at));
        inbox.decide(&key, true).unwrap();
        assert!(inbox.receive(&key, "two", "after approval", at));
        assert_eq!(inbox.incoming().as_ref(), Some(&key));
        inbox.focus(Some(&key));
        assert!(inbox.receive(&key, "three", "reading", at));
        assert!(inbox.incoming().is_none());
        inbox.focus(None);
        let mut p = Preferences {
            requests: Requests::Friends,
            ..Default::default()
        };
        inbox.configure(&p);
        assert!(!inbox.receive(&key, "four", "no longer allowed", at));
        assert!(inbox.threads.is_empty());
        inbox.follows.insert(key.clone());
        assert!(inbox.receive(&key, "five", "friend", at));
        assert_eq!(inbox.incoming().as_ref(), Some(&key));
        p.disable_message_notices = true;
        inbox.configure(&p);
        assert!(inbox.receive(&key, "six", "alerts off", at));
        assert!(inbox.incoming().is_none());
    }

    #[test]
    fn offline_settings_scope_contact_metadata_and_keep_message_bodies_in_memory() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        assert!(!s.prefs.show_presence && !s.friends.enabled());
        assert_eq!(s.prefs.requests, Requests::Recent);
        assert!(s.apply("presence").is_err());
        s.apply("create")?;
        let old = s.prefs.selected.clone().unwrap();
        let contact = person();
        s.social_command(&format!(r#"played:["{contact}"]"#))?;
        assert!(s.friends.receive(&contact, "first", "private body", now()));
        assert!(s.friends.threads[0].messages[0].created_at > 0);
        s.friends.decide(&contact, true)?;
        let data = std::fs::read_to_string(s.friends.path.as_ref().unwrap())?;
        assert!(!data.contains("private body"));
        s.friends.go_offline();
        assert!(s.friends.trusted(&contact) && s.friends.threads.is_empty());
        s.apply("create")?;
        assert!(s.friends.threads.is_empty() && !s.friends.trusted(&contact));
        s.apply(&format!("select:{old}"))?;
        assert!(s.friends.trusted(&contact) && !s.friends.enabled());
        s.apply("requests:friends")?;
        s.apply("messages")?;
        s.apply("joins")?;
        s.apply("signout")?;
        let p = Preferences::load(dir.path())?;
        assert!(p.disable_message_notices && p.disable_join_notices && !p.show_presence);
        assert_eq!(p.requests, Requests::Friends);
        Ok(())
    }
}
