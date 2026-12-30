//! Friends-only encrypted presence heartbeats and NIP-59 friend handshakes.
//! Wire-compatible with `src/presence.ts` and verified by `tests/parity-vectors.json`.
use anyhow::{Result, bail, ensure};
use nostr::{
    Event, EventBuilder, EventId, Keys, Kind, PublicKey, SecretKey, Tag, Tags, Timestamp,
    nips::nip44,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const PRESENCE_KIND: u16 = 30315;
pub const PRESENCE_D_TAG: &str = "p";
pub const PRESENCE_TTL_SEC: u64 = 180;

pub const FRIEND_WRAP_KIND: u16 = 1059;
pub const FRIEND_SEAL_KIND: u16 = 13;
pub const FRIEND_SIGNAL_KIND: u16 = 24279;
pub const FRIEND_SIGNAL_APP: &str = "iris-games";
pub const FRIEND_WRAP_TTL_SEC: u64 = 30 * 24 * 3600;
pub const FRIEND_WRAP_JITTER_SEC: u64 = 48 * 3600;

pub const LAN_CARD_KIND: u16 = 24280;
pub const LAN_CARD_TAG: &str = "iris-games-lan-v1";
pub const LAN_CARD_TTL_SEC: u64 = 180;
pub const LAN_SIGNAL_TAG: &str = "iris-games-lan-signal-v1";

const MAX_PRESENCE_CIPHERTEXT: usize = 4096;
const MAX_WRAP_CIPHERTEXT: usize = 16_384;
const MAX_LAN_CARD_CONTENT: usize = 256;
const MAX_LAN_SIGNAL_CIPHERTEXT: usize = 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceChannel {
    pub channel_sk: String,
    pub channel_pk: String,
    pub read_sk: String,
    pub epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendPresenceGrant {
    pub pubkey: String,
    pub channel_pk: String,
    pub read_sk: String,
    pub epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FriendSignal {
    FriendRequest,
    PresenceGrant {
        channel_pk: String,
        read_sk: String,
        epoch: u64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenedFriendWrap {
    pub wrap_id: String,
    pub sender: String,
    pub created_at: u64,
    pub signal: FriendSignal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresenceGame {
    pub author: String,
    pub package_name: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecryptedPresence {
    pub pubkey: String,
    pub status: String,
    pub game_name: Option<String>,
    pub game_key: Option<String>,
    pub fips_peer: Option<String>,
    pub updated_at: u64,
    pub expires_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecryptedPresenceResult {
    Presence(DecryptedPresence),
    Clear { pubkey: String, updated_at: u64 },
}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn is_fips_peer(value: &str) -> bool {
    (value.starts_with("02") || value.starts_with("03")) && is_lower_hex(value, 66)
}

fn same_fips_peer(a: &str, b: &str) -> bool {
    is_fips_peer(a) && is_fips_peer(b) && a[2..] == b[2..]
}

fn valid_package_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn clean_label(raw: &str, max: usize) -> String {
    let mut out = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        let ctrl = ch.is_control()
            || matches!(
                ch,
                '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            );
        if ctrl || ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
        if out.chars().count() >= max {
            break;
        }
    }
    out.trim().chars().take(max).collect()
}

fn single_tag<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    let mut hits = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == key));
    let val = hits.next()?.content()?;
    hits.next().is_none().then_some(val)
}

impl PresenceChannel {
    pub fn generate(prev_epoch: u64, now_sec: u64) -> Self {
        let ch_keys = Keys::generate();
        let read_keys = Keys::generate();
        Self {
            channel_sk: ch_keys.secret_key().to_secret_hex(),
            channel_pk: ch_keys.public_key().to_hex(),
            read_sk: read_keys.secret_key().to_secret_hex(),
            epoch: prev_epoch.saturating_add(1).max(now_sec).max(1),
        }
    }

    pub fn is_valid(&self) -> bool {
        if self.epoch == 0
            || !is_lower_hex(&self.channel_sk, 64)
            || !is_lower_hex(&self.channel_pk, 64)
            || !is_lower_hex(&self.read_sk, 64)
        {
            return false;
        }
        let Ok(sk) = SecretKey::from_hex(&self.channel_sk) else {
            return false;
        };
        if SecretKey::from_hex(&self.read_sk).is_err() {
            return false;
        }
        Keys::new(sk).public_key().to_hex() == self.channel_pk
    }
}

impl FriendPresenceGrant {
    pub fn is_valid(&self) -> bool {
        self.epoch > 0
            && is_lower_hex(&self.pubkey, 64)
            && is_lower_hex(&self.channel_pk, 64)
            && is_lower_hex(&self.read_sk, 64)
            && PublicKey::from_hex(&self.pubkey).is_ok()
            && PublicKey::from_hex(&self.channel_pk).is_ok()
            && SecretKey::from_hex(&self.read_sk).is_ok()
    }
}

pub fn build_encrypted_presence(
    channel: &PresenceChannel,
    clear: bool,
    fips_peer: Option<&str>,
    game: Option<&PresenceGame>,
    now_sec: u64,
) -> Result<Event> {
    ensure!(channel.is_valid(), "Invalid presence channel");
    let ch_keys = Keys::new(SecretKey::from_hex(&channel.channel_sk)?);
    if clear {
        let tags = vec![
            Tag::parse(["d", PRESENCE_D_TAG])?,
            Tag::parse(["expiration", &(now_sec + 60).to_string()])?,
        ];
        return Ok(EventBuilder::new(Kind::from(PRESENCE_KIND), "")
            .tags(tags)
            .custom_created_at(Timestamp::from(now_sec))
            .sign_with_keys(&ch_keys)?);
    }

    let exp = now_sec + PRESENCE_TTL_SEC;
    let mut payload = json!({
        "v": 1,
        "status": "online",
        "exp": exp,
    });
    if let Some(g) = game
        && is_lower_hex(&g.author, 64)
        && valid_package_name(&g.package_name)
    {
        let title = clean_label(&g.name, 80);
        if !title.is_empty() {
            payload["status"] = json!("playing");
            payload["game"] = json!({
                "author": g.author,
                "packageName": g.package_name,
                "name": title,
            });
        }
    }
    if let Some(peer) = fips_peer.filter(|p| is_fips_peer(p)) {
        payload["fips"] = json!(peer);
    }

    let read_sk = SecretKey::from_hex(&channel.read_sk)?;
    let ch_pk = PublicKey::from_hex(&channel.channel_pk)?;
    let encrypted = nip44::encrypt(&read_sk, &ch_pk, payload.to_string(), nip44::Version::V2)?;
    let tags = vec![
        Tag::parse(["d", PRESENCE_D_TAG])?,
        Tag::parse(["expiration", &exp.to_string()])?,
    ];
    Ok(EventBuilder::new(Kind::from(PRESENCE_KIND), encrypted)
        .tags(tags)
        .custom_created_at(Timestamp::from(now_sec))
        .sign_with_keys(&ch_keys)?)
}

pub fn decrypt_presence(
    grant: &FriendPresenceGrant,
    event: &Event,
    now_sec: u64,
) -> Option<DecryptedPresenceResult> {
    if !grant.is_valid() {
        return None;
    }
    let created = event.created_at.as_secs();
    if event.kind.as_u16() != PRESENCE_KIND
        || event.pubkey.to_hex() != grant.channel_pk
        || event.tags.len() > 8
        || event.content.len() > MAX_PRESENCE_CIPHERTEXT
        || single_tag(event, "d") != Some(PRESENCE_D_TAG)
        || created > now_sec.saturating_add(120)
        || event.verify().is_err()
    {
        return None;
    }

    if event.content.is_empty() {
        return Some(DecryptedPresenceResult::Clear {
            pubkey: grant.pubkey.clone(),
            updated_at: created,
        });
    }

    if now_sec.saturating_sub(created) > PRESENCE_TTL_SEC * 3 {
        return None;
    }

    let outer_exp = single_tag(event, "expiration").and_then(|s| s.parse::<u64>().ok());
    if outer_exp.is_some_and(|exp| exp <= now_sec) {
        return None;
    }

    let read_sk = SecretKey::from_hex(&grant.read_sk).ok()?;
    let ch_pk = PublicKey::from_hex(&grant.channel_pk).ok()?;
    let plaintext = nip44::decrypt(&read_sk, &ch_pk, &event.content).ok()?;
    let data: Value = serde_json::from_str(&plaintext).ok()?;
    if data.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let status = data.get("status").and_then(Value::as_str)?;
    if status != "online" && status != "playing" {
        return None;
    }
    let inner_exp = data.get("exp").and_then(Value::as_u64)?;
    if inner_exp <= now_sec {
        return None;
    }

    let mut expires_at = inner_exp.min(created.saturating_add(PRESENCE_TTL_SEC * 3));
    if let Some(exp) = outer_exp {
        expires_at = expires_at.min(exp);
    }
    if expires_at <= now_sec {
        return None;
    }

    let fips_peer = data
        .get("fips")
        .and_then(Value::as_str)
        .filter(|p| is_fips_peer(p))
        .map(str::to_owned);

    if status == "playing"
        && let Some(game) = data.get("game").and_then(Value::as_object)
        && let Some(author) = game
            .get("author")
            .and_then(Value::as_str)
            .filter(|a| is_lower_hex(a, 64))
        && let Some(pkg) = game
            .get("packageName")
            .and_then(Value::as_str)
            .filter(|p| valid_package_name(p))
        && let Some(name) = game
            .get("name")
            .and_then(Value::as_str)
            .map(|n| clean_label(n, 80))
            .filter(|n| !n.is_empty())
    {
        return Some(DecryptedPresenceResult::Presence(DecryptedPresence {
            pubkey: grant.pubkey.clone(),
            status: "playing".into(),
            game_name: Some(name),
            game_key: Some(format!("{author}/{pkg}")),
            fips_peer,
            updated_at: created,
            expires_at,
        }));
    }

    Some(DecryptedPresenceResult::Presence(DecryptedPresence {
        pubkey: grant.pubkey.clone(),
        status: "online".into(),
        game_name: None,
        game_key: None,
        fips_peer,
        updated_at: created,
        expires_at,
    }))
}

fn serialize_signal(signal: &FriendSignal) -> Result<String> {
    let value = match signal {
        FriendSignal::FriendRequest => json!({
            "v": 1,
            "app": FRIEND_SIGNAL_APP,
            "type": "friend_request",
        }),
        FriendSignal::PresenceGrant {
            channel_pk,
            read_sk,
            epoch,
        } => {
            ensure!(
                *epoch > 0
                    && is_lower_hex(channel_pk, 64)
                    && is_lower_hex(read_sk, 64)
                    && PublicKey::from_hex(channel_pk).is_ok()
                    && SecretKey::from_hex(read_sk).is_ok(),
                "Invalid presence grant"
            );
            json!({
                "v": 1,
                "app": FRIEND_SIGNAL_APP,
                "type": "presence_grant",
                "channelPk": channel_pk,
                "readSk": read_sk,
                "epoch": epoch,
            })
        }
    };
    Ok(value.to_string())
}

fn parse_signal(raw: &Value) -> Option<FriendSignal> {
    let obj = raw.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(1)
        || obj.get("app").and_then(Value::as_str) != Some(FRIEND_SIGNAL_APP)
    {
        return None;
    }
    match obj.get("type").and_then(Value::as_str)? {
        "friend_request" => Some(FriendSignal::FriendRequest),
        "presence_grant" => {
            let channel_pk = obj.get("channelPk").and_then(Value::as_str)?;
            let read_sk = obj.get("readSk").and_then(Value::as_str)?;
            let epoch = obj.get("epoch").and_then(Value::as_u64)?;
            if epoch == 0
                || !is_lower_hex(channel_pk, 64)
                || !is_lower_hex(read_sk, 64)
                || PublicKey::from_hex(channel_pk).is_err()
                || SecretKey::from_hex(read_sk).is_err()
            {
                return None;
            }
            Some(FriendSignal::PresenceGrant {
                channel_pk: channel_pk.to_owned(),
                read_sk: read_sk.to_owned(),
                epoch,
            })
        }
        _ => None,
    }
}

pub fn build_friend_wrap(
    sender: &Keys,
    recipient: PublicKey,
    signal: &FriendSignal,
    now_sec: u64,
) -> Result<Event> {
    if sender.public_key() == recipient {
        bail!("Cannot send friend signal to self");
    }
    let content = serialize_signal(signal)?;
    let p_tag = Tag::parse(["p", &recipient.to_hex()])?;
    let rumor_ts = Timestamp::from(now_sec);
    let rumor_kind = Kind::from(FRIEND_SIGNAL_KIND);
    let rumor_tags = Tags::from_list(vec![p_tag]);
    let rumor_id = EventId::new(
        &sender.public_key(),
        &rumor_ts,
        &rumor_kind,
        &rumor_tags,
        &content,
    );
    let rumor_json = json!({
        "id": rumor_id.to_hex(),
        "pubkey": sender.public_key().to_hex(),
        "created_at": now_sec,
        "kind": FRIEND_SIGNAL_KIND,
        "tags": [["p", recipient.to_hex()]],
        "content": content,
    })
    .to_string();

    let encrypted_rumor = nip44::encrypt(
        sender.secret_key(),
        &recipient,
        rumor_json,
        nip44::Version::V2,
    )?;
    let seal_jitter = rand::random::<u64>() % FRIEND_WRAP_JITTER_SEC;
    let seal = EventBuilder::new(Kind::from(FRIEND_SEAL_KIND), encrypted_rumor)
        .custom_created_at(Timestamp::from(now_sec.saturating_sub(seal_jitter)))
        .sign_with_keys(sender)?;

    let wrap_keys = Keys::generate();
    let wrap_content = nip44::encrypt(
        wrap_keys.secret_key(),
        &recipient,
        serde_json::to_string(&seal)?,
        nip44::Version::V2,
    )?;
    let wrap_jitter = rand::random::<u64>() % FRIEND_WRAP_JITTER_SEC;
    let wrap_tags = vec![
        Tag::parse(["p", &recipient.to_hex()])?,
        Tag::parse(["expiration", &(now_sec + FRIEND_WRAP_TTL_SEC).to_string()])?,
    ];
    Ok(
        EventBuilder::new(Kind::from(FRIEND_WRAP_KIND), wrap_content)
            .tags(wrap_tags)
            .custom_created_at(Timestamp::from(now_sec.saturating_sub(wrap_jitter)))
            .sign_with_keys(&wrap_keys)?,
    )
}

pub fn open_friend_wrap(recipient: &Keys, wrap: &Event, now_sec: u64) -> Option<OpenedFriendWrap> {
    let my_hex = recipient.public_key().to_hex();
    if wrap.kind.as_u16() != FRIEND_WRAP_KIND
        || wrap.content.is_empty()
        || wrap.content.len() > MAX_WRAP_CIPHERTEXT
        || wrap.tags.len() > 8
        || !wrap.tags.iter().any(|t| {
            t.as_slice().first().map(String::as_str) == Some("p")
                && t.content() == Some(my_hex.as_str())
        })
        || wrap.verify().is_err()
    {
        return None;
    }

    let seal_json = nip44::decrypt(recipient.secret_key(), &wrap.pubkey, &wrap.content).ok()?;
    let seal: Event = serde_json::from_str(&seal_json).ok()?;
    if seal.kind.as_u16() != FRIEND_SEAL_KIND
        || seal.pubkey == recipient.public_key()
        || !seal.tags.is_empty()
        || seal.content.is_empty()
        || seal.content.len() > MAX_WRAP_CIPHERTEXT
        || seal.verify().is_err()
    {
        return None;
    }

    let rumor_json = nip44::decrypt(recipient.secret_key(), &seal.pubkey, &seal.content).ok()?;
    let rumor: Value = serde_json::from_str(&rumor_json).ok()?;
    let obj = rumor.as_object()?;
    let kind = obj.get("kind").and_then(Value::as_u64)?;
    let pubkey = obj.get("pubkey").and_then(Value::as_str)?;
    let created_at = obj.get("created_at").and_then(Value::as_u64)?;
    let content = obj.get("content").and_then(Value::as_str)?;
    let tags_val = obj.get("tags").and_then(Value::as_array)?;
    if kind != u64::from(FRIEND_SIGNAL_KIND)
        || pubkey != seal.pubkey.to_hex()
        || created_at > now_sec.saturating_add(120)
        || content.is_empty()
        || content.len() > 4096
        || tags_val.len() > 8
    {
        return None;
    }

    let mut parsed_tags = Vec::with_capacity(tags_val.len());
    let mut addressed = false;
    for tag_val in tags_val {
        let items = tag_val.as_array()?;
        let strings: Option<Vec<String>> = items
            .iter()
            .map(|v| v.as_str().map(str::to_owned))
            .collect();
        let strings = strings?;
        if strings.first().map(String::as_str) == Some("p")
            && strings.get(1).map(String::as_str) == Some(my_hex.as_str())
        {
            addressed = true;
        }
        parsed_tags.push(Tag::parse(strings).ok()?);
    }
    if !addressed {
        return None;
    }
    if let Some(id_hex) = obj.get("id").and_then(Value::as_str) {
        let expected_tags = Tags::from_list(parsed_tags);
        let expected = EventId::new(
            &seal.pubkey,
            &Timestamp::from(created_at),
            &Kind::from(FRIEND_SIGNAL_KIND),
            &expected_tags,
            content,
        );
        if id_hex != expected.to_hex() {
            return None;
        }
    }

    let signal_val: Value = serde_json::from_str(content).ok()?;
    let signal = parse_signal(&signal_val)?;
    if matches!(signal, FriendSignal::FriendRequest)
        && now_sec.saturating_sub(created_at) > FRIEND_WRAP_TTL_SEC
    {
        return None;
    }

    Some(OpenedFriendWrap {
        wrap_id: wrap.id.to_hex(),
        sender: seal.pubkey.to_hex(),
        created_at,
        signal,
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LanCard {
    pub pubkey: String,
    pub name: String,
    pub fips_peer: String,
    pub updated_at: u64,
    pub expires_at: u64,
}

/// Build an ephemeral signed LAN identity card bound to the sender's current FIPS peer key.
/// Never published to Nostr relays; exchanged only directly over local-network FIPS links.
pub fn build_lan_card(
    keys: &Keys,
    fips_peer: &str,
    display_name: Option<&str>,
    now_sec: u64,
) -> Result<Event> {
    ensure!(is_fips_peer(fips_peer), "Invalid FIPS peer");
    let exp = now_sec.saturating_add(LAN_CARD_TTL_SEC);
    let mut payload = json!({ "v": 1 });
    if let Some(name) = display_name
        .map(str::trim)
        .filter(|n| crate::names::is_valid_display_name(n))
    {
        payload["name"] = json!(name);
    }
    let tags = vec![
        Tag::parse(["t", LAN_CARD_TAG])?,
        Tag::parse(["fips", fips_peer])?,
        Tag::parse(["expiration", &exp.to_string()])?,
    ];
    Ok(
        EventBuilder::new(Kind::from(LAN_CARD_KIND), payload.to_string())
            .tags(tags)
            .custom_created_at(Timestamp::from(now_sec))
            .sign_with_keys(keys)?,
    )
}

pub fn verify_lan_card(event: &Event, expected_fips_peer: &str, now_sec: u64) -> Option<LanCard> {
    if !is_fips_peer(expected_fips_peer) {
        return None;
    }
    let created = event.created_at.as_secs();
    if event.kind.as_u16() != LAN_CARD_KIND
        || event.tags.len() > 8
        || event.content.len() > MAX_LAN_CARD_CONTENT
        || single_tag(event, "t") != Some(LAN_CARD_TAG)
        || !single_tag(event, "fips").is_some_and(|tag| same_fips_peer(tag, expected_fips_peer))
        || created > now_sec.saturating_add(120)
        || now_sec.saturating_sub(created) > LAN_CARD_TTL_SEC * 2
        || event.verify().is_err()
    {
        return None;
    }
    let outer_exp = single_tag(event, "expiration").and_then(|s| s.parse::<u64>().ok());
    if outer_exp.is_some_and(|exp| exp <= now_sec) {
        return None;
    }
    let mut expires_at = created.saturating_add(LAN_CARD_TTL_SEC * 2);
    if let Some(exp) = outer_exp {
        expires_at = expires_at.min(exp);
    }
    if expires_at <= now_sec {
        return None;
    }
    let data: Value = serde_json::from_str(&event.content).ok()?;
    if data.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let name = data
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|n| crate::names::is_valid_display_name(n))
        .map(str::to_owned)
        .unwrap_or_else(|| crate::names::fallback(event.pubkey));
    Some(LanCard {
        pubkey: event.pubkey.to_hex(),
        name,
        fips_peer: expected_fips_peer.to_owned(),
        updated_at: created,
        expires_at,
    })
}

/// Build a compact NIP-44-encrypted friend signal for direct authenticated LAN FIPS delivery
/// so friend requests and acceptances work offline without Nostr relays.
pub fn build_direct_friend_signal(
    sender: &Keys,
    recipient: PublicKey,
    fips_peer: &str,
    signal: &FriendSignal,
    now_sec: u64,
) -> Result<Event> {
    if sender.public_key() == recipient {
        bail!("Cannot send friend signal to self");
    }
    ensure!(is_fips_peer(fips_peer), "Invalid FIPS peer");
    let plaintext = serialize_signal(signal)?;
    let ciphertext = nip44::encrypt(
        sender.secret_key(),
        &recipient,
        plaintext,
        nip44::Version::V2,
    )?;
    let tags = vec![
        Tag::parse(["p", &recipient.to_hex()])?,
        Tag::parse(["fips", fips_peer])?,
        Tag::parse(["t", LAN_SIGNAL_TAG])?,
    ];
    Ok(
        EventBuilder::new(Kind::from(FRIEND_SIGNAL_KIND), ciphertext)
            .tags(tags)
            .custom_created_at(Timestamp::from(now_sec))
            .sign_with_keys(sender)?,
    )
}

pub fn open_direct_friend_signal(
    recipient: &Keys,
    event: &Event,
    expected_fips_peer: &str,
    now_sec: u64,
) -> Option<OpenedFriendWrap> {
    if !is_fips_peer(expected_fips_peer) {
        return None;
    }
    let my_hex = recipient.public_key().to_hex();
    let created = event.created_at.as_secs();
    if event.kind.as_u16() != FRIEND_SIGNAL_KIND
        || event.pubkey == recipient.public_key()
        || event.tags.len() > 8
        || event.content.is_empty()
        || event.content.len() > MAX_LAN_SIGNAL_CIPHERTEXT
        || single_tag(event, "p") != Some(my_hex.as_str())
        || !single_tag(event, "fips").is_some_and(|tag| same_fips_peer(tag, expected_fips_peer))
        || single_tag(event, "t") != Some(LAN_SIGNAL_TAG)
        || created > now_sec.saturating_add(120)
        || now_sec.saturating_sub(created) > 300
        || event.verify().is_err()
    {
        return None;
    }
    let plaintext = nip44::decrypt(recipient.secret_key(), &event.pubkey, &event.content).ok()?;
    let signal_val: Value = serde_json::from_str(&plaintext).ok()?;
    let signal = parse_signal(&signal_val)?;
    Some(OpenedFriendWrap {
        wrap_id: event.id.to_hex(),
        sender: event.pubkey.to_hex(),
        created_at: created,
        signal,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_card_and_direct_signal_verify_fips_binding_names_and_mtu_bounds() -> Result<()> {
        let alice = Keys::generate();
        let bob = Keys::generate();
        let now_sec = 1_767_100_000;
        let peer_a = format!("02{}", "a".repeat(64));
        let peer_b = format!("03{}", "b".repeat(64));

        let card = build_lan_card(&alice, &peer_a, Some("Sirius"), now_sec)?;
        let packet_bytes = json!({"v": 1, "type": "lan_card", "card": card}).to_string();
        assert!(
            packet_bytes.len() < 1100,
            "lan_card packet must fit comfortably inside a single UDP FIPS MTU ({} bytes)",
            packet_bytes.len()
        );
        let parsed = verify_lan_card(&card, &peer_a, now_sec).unwrap();
        assert_eq!(parsed.pubkey, alice.public_key().to_hex());
        assert_eq!(parsed.name, "Sirius");
        assert_eq!(parsed.fips_peer, peer_a);
        // Same x-only FIPS peer with opposite parity prefix (03 vs 02) also verifies.
        let peer_a_odd = format!("03{}", "a".repeat(64));
        assert!(verify_lan_card(&card, &peer_a_odd, now_sec).is_some());
        // Reject wrong FIPS source peer (prevents forwarding/spoofing) and expired cards.
        assert!(verify_lan_card(&card, &peer_b, now_sec).is_none());
        assert!(verify_lan_card(&card, &peer_a, now_sec + LAN_CARD_TTL_SEC).is_none());

        // Unsafe or npub-looking names fall back to deterministic coolName.
        let bad_name = build_lan_card(&alice, &peer_a, Some("npub1spoof"), now_sec)?;
        let fallback = verify_lan_card(&bad_name, &peer_a, now_sec).unwrap();
        assert_eq!(fallback.name, crate::names::fallback(alice.public_key()));

        // Direct LAN friend signals (both FriendRequest and PresenceGrant) stay well under MTU.
        let ch = PresenceChannel::generate(0, now_sec);
        for signal in [
            FriendSignal::FriendRequest,
            FriendSignal::PresenceGrant {
                channel_pk: ch.channel_pk.clone(),
                read_sk: ch.read_sk.clone(),
                epoch: ch.epoch,
            },
        ] {
            let ev =
                build_direct_friend_signal(&alice, bob.public_key(), &peer_a, &signal, now_sec)?;
            let wire = json!({"v": 1, "type": "signal", "event": ev}).to_string();
            assert!(
                wire.len() < 1100,
                "direct friend signal must fit in one UDP FIPS datagram ({} bytes)",
                wire.len()
            );
            let opened = open_direct_friend_signal(&bob, &ev, &peer_a, now_sec).unwrap();
            assert_eq!(opened.sender, alice.public_key().to_hex());
            assert_eq!(opened.signal, signal);
            assert!(open_direct_friend_signal(&bob, &ev, &peer_b, now_sec).is_none());
            assert!(open_direct_friend_signal(&alice, &ev, &peer_a, now_sec).is_none());
        }
        Ok(())
    }

    #[test]
    fn web_encrypted_presence_and_friend_wrap_parity_vectors() -> Result<()> {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../tests/parity-vectors.json"))?;
        let v = &vectors["friendPresence"];
        let alice_pk = v["alicePk"].as_str().unwrap();
        let bob_keys = Keys::new(SecretKey::from_hex(v["bobSk"].as_str().unwrap())?);
        let channel_pk = v["channelPk"].as_str().unwrap();
        let read_sk = v["readSk"].as_str().unwrap();
        let epoch = v["epoch"].as_u64().unwrap();
        let now_sec = v["nowSec"].as_u64().unwrap();

        let request_wrap: Event = serde_json::from_value(v["requestWrap"].clone())?;
        let opened_req = open_friend_wrap(&bob_keys, &request_wrap, now_sec).unwrap();
        assert_eq!(opened_req.sender, alice_pk);
        assert_eq!(opened_req.signal, FriendSignal::FriendRequest);

        let grant_wrap: Event = serde_json::from_value(v["grantWrap"].clone())?;
        let opened_grant = open_friend_wrap(&bob_keys, &grant_wrap, now_sec + 1).unwrap();
        assert_eq!(opened_grant.sender, alice_pk);
        assert_eq!(
            opened_grant.signal,
            FriendSignal::PresenceGrant {
                channel_pk: channel_pk.into(),
                read_sk: read_sk.into(),
                epoch,
            }
        );

        let grant = FriendPresenceGrant {
            pubkey: alice_pk.into(),
            channel_pk: channel_pk.into(),
            read_sk: read_sk.into(),
            epoch,
        };
        let playing: Event = serde_json::from_value(v["playingEvent"].clone())?;
        match decrypt_presence(&grant, &playing, now_sec).unwrap() {
            DecryptedPresenceResult::Presence(p) => {
                assert_eq!(p.pubkey, alice_pk);
                assert_eq!(p.status, "playing");
                assert_eq!(p.game_name.as_deref(), Some("Quake"));
                assert_eq!(
                    p.game_key.as_deref(),
                    Some(format!("{}/quake", v["gameAuthor"].as_str().unwrap()).as_str())
                );
                assert_eq!(p.fips_peer.as_deref(), v["fipsPeer"].as_str());
                assert_eq!(p.expires_at, now_sec + PRESENCE_TTL_SEC);
            }
            _ => panic!("expected playing presence"),
        }
        assert!(decrypt_presence(&grant, &playing, now_sec + PRESENCE_TTL_SEC).is_none());

        let clear: Event = serde_json::from_value(v["clearEvent"].clone())?;
        assert_eq!(
            decrypt_presence(&grant, &clear, now_sec + 10),
            Some(DecryptedPresenceResult::Clear {
                pubkey: alice_pk.into(),
                updated_at: now_sec + 10,
            })
        );

        // Wrong reader key cannot decrypt.
        let wrong_grant = FriendPresenceGrant {
            read_sk: Keys::generate().secret_key().to_secret_hex(),
            ..grant.clone()
        };
        assert!(decrypt_presence(&wrong_grant, &playing, now_sec).is_none());

        // Rust-built events roundtrip cleanly.
        let ch = PresenceChannel::generate(0, now_sec);
        let peer = format!("02{}", "b".repeat(64));
        let built = build_encrypted_presence(&ch, false, Some(&peer), None, now_sec)?;
        let g = FriendPresenceGrant {
            pubkey: alice_pk.into(),
            channel_pk: ch.channel_pk.clone(),
            read_sk: ch.read_sk.clone(),
            epoch: ch.epoch,
        };
        assert!(matches!(
            decrypt_presence(&g, &built, now_sec),
            Some(DecryptedPresenceResult::Presence(p)) if p.fips_peer.as_deref() == Some(peer.as_str())
        ));

        let alice_keys = Keys::new(SecretKey::from_hex(v["aliceSk"].as_str().unwrap())?);
        let rust_wrap = build_friend_wrap(
            &alice_keys,
            bob_keys.public_key(),
            &FriendSignal::PresenceGrant {
                channel_pk: ch.channel_pk.clone(),
                read_sk: ch.read_sk.clone(),
                epoch: ch.epoch,
            },
            now_sec,
        )?;
        let opened = open_friend_wrap(&bob_keys, &rust_wrap, now_sec).unwrap();
        assert_eq!(opened.sender, alice_pk);
        assert!(matches!(
            opened.signal,
            FriendSignal::PresenceGrant { epoch, .. } if epoch == ch.epoch
        ));
        Ok(())
    }
}
