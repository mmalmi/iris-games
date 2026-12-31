//! Translate search input and OS link events into local routes only.
//! A link never supplies a relay, file path, seed, or mirror.
use crate::package::valid_name;
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hashtree_core::{nhash_decode, nhash_encode_full};
use nostr::{
    PublicKey,
    nips::nip19::{FromBech32, ToBech32},
};

#[derive(Default, Debug)]
pub struct Address {
    pub author: Option<PublicKey>,
    pub name: Option<String>,
    pub pin: Option<String>,
    pub version: Option<String>,
    pub session: Option<String>,
    pub play: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ParsedInvite {
    pub token: String,
    pub same_game: bool,
}

fn check_hex(s: &str, lo: usize, hi: usize) -> bool {
    (lo..=hi).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// Pack compressed 33-byte FIPS peer key + 16..32-byte room secret into unpadded base64url.
pub fn encode_join_token(peer_hex: &str, secret_hex: &str) -> Result<String> {
    ensure!(
        (peer_hex.starts_with("02") || peer_hex.starts_with("03"))
            && check_hex(peer_hex, 66, 66)
            && check_hex(secret_hex, 32, 64)
            && secret_hex.len().is_multiple_of(2),
        "Invalid invite"
    );
    let mut bytes = hex::decode(peer_hex).context("Invalid invite")?;
    bytes.extend_from_slice(&hex::decode(secret_hex).context("Invalid invite")?);
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn decode_join_token(v: &str) -> Result<(String, String)> {
    ensure!((66..=87).contains(&v.len()), "Invalid invite");
    let bytes = URL_SAFE_NO_PAD.decode(v).context("Invalid invite")?;
    ensure!(
        (49..=65).contains(&bytes.len())
            && matches!(bytes[0], 0x02 | 0x03)
            && URL_SAFE_NO_PAD.encode(&bytes) == v,
        "Invalid invite"
    );
    Ok((hex::encode(&bytes[..33]), hex::encode(&bytes[33..])))
}

fn check_join(v: &str) -> Result<()> {
    decode_join_token(v)?;
    Ok(())
}

pub fn parse_invite(input: &str, current_link: Option<&str>) -> Result<ParsedInvite> {
    let trimmed = input.trim();
    ensure!(!trimmed.is_empty(), "Paste an invite link or room code");
    if trimmed.starts_with('#') {
        ensure!(trimmed.len() <= 160, "Invite code is too long");
        if let Some(value) = trimmed.strip_prefix("#join=") {
            check_join(value)?;
        } else if let Some(value) = trimmed.strip_prefix("#world=") {
            ensure!(check_hex(value, 32, 64), "Invalid world invite");
        } else if trimmed.starts_with("#save=") {
            bail!("Open shared saves in the browser.");
        } else {
            bail!("Expected an invite starting with #join= or #world=");
        }
        return Ok(ParsedInvite {
            token: trimmed.to_owned(),
            same_game: true,
        });
    }
    let parsed = Address::parse(trimmed)?;
    let token = parsed
        .session
        .clone()
        .context("Expected an invite link or room code")?;
    if token.starts_with("#save=") {
        bail!("Open shared saves in the browser.");
    }
    ensure!(
        token.starts_with("#join=") || token.starts_with("#world="),
        "Expected an invite link or room code"
    );
    let same_game = match current_link.filter(|s| !s.is_empty()).and_then(|link| {
        normalize_stored_link(link)
            .and_then(|norm| Address::parse(&norm).ok())
            .or_else(|| Address::parse(link).ok())
    }) {
        Some(current) => {
            parsed.path() == current.path()
                && match (&parsed.pin, &current.pin) {
                    (Some(a), Some(b)) => a == b,
                    _ => true,
                }
        }
        None => true,
    };
    Ok(ParsedInvite { token, same_game })
}

/// Format a canonical shareable web play link (`https://games.iris.to/<npub>/<name>/play`
/// or standalone `https://games.iris.to/#/<nhash>`), normalizing legacy `#/<npub>/.../play?nhash=...`
/// links stored by older native builds while rejecting any link carrying a session secret.
pub fn normalize_stored_link(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("https://games.iris.to/") {
        return None;
    }
    if let Ok(addr) = Address::parse(trimmed) {
        if !addr.play || addr.session.is_some() || addr.version.is_some() {
            return None;
        }
        return Some(addr.canonical_play_url());
    }
    // Upgrade legacy native links of the form `https://games.iris.to/#/<npub>/<name>/play?nhash=<pin>`.
    let rest = trimmed.strip_prefix("https://games.iris.to/")?;
    let body = rest.strip_prefix("#/").unwrap_or(rest);
    let (path, query) = body.split_once('?')?;
    if !path.starts_with("npub1") || !path.ends_with("/play") || path.contains('#') {
        return None;
    }
    let mut saw_nhash = false;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "nhash" && !saw_nhash && pin(&v).is_ok() {
            saw_nhash = true;
        } else {
            return None;
        }
    }
    if !saw_nhash {
        return None;
    }
    let addr = Address::parse(&format!("https://games.iris.to/{path}")).ok()?;
    (addr.play && addr.name.is_some() && addr.pin.is_none() && addr.session.is_none())
        .then(|| addr.canonical_play_url())
}

/// Only publisher/game links follow updates. A standalone content pin,
/// import or invitation must never become a request for a different build.
pub fn library_game_link(raw: &str) -> Option<String> {
    let link = normalize_stored_link(raw)?;
    link.ends_with("/play").then_some(link)
}

/// Format a shareable multiplayer invite URL from a canonical play link and `#join=` / `#world=` token.
/// Clean path URLs append `#join=...` directly; standalone `#/<nhash>` URLs append `?join=...`.
pub fn format_share_invite(base_link: &str, invite: &str) -> String {
    if base_link.is_empty() {
        return invite.to_owned();
    }
    if base_link.contains("#/") {
        let separator = if base_link.contains('?') { '&' } else { '?' };
        return format!("{base_link}{separator}{}", invite.trim_start_matches('#'));
    }
    format!("{base_link}{invite}")
}

/// Whether `link` is already a canonical, secret-free shareable play link.
pub fn is_canonical_play_link(link: &str) -> bool {
    normalize_stored_link(link).is_some_and(|norm| norm == link)
}
pub fn pin(value: &str) -> Result<String> {
    ensure!(
        value.len() <= 134
            && value.starts_with("nhash1")
            && nhash_encode_full(&nhash_decode(value)?)? == value,
        "Invalid game hash"
    );
    Ok(value.to_string())
}

impl Address {
    pub fn path(&self) -> String {
        match (&self.author, &self.name) {
            (Some(pk), Some(name)) => format!("{}/{name}", pk.to_bech32().unwrap()),
            (Some(pk), None) => pk.to_bech32().unwrap(),
            _ => self.pin.clone().unwrap_or_default(),
        }
    }
    pub fn canonical_play_url(&self) -> String {
        if self.author.is_some() && self.name.is_some() && self.pin.is_none() {
            format!("https://games.iris.to/{}/play", self.path())
        } else if let Some(pin) = &self.pin {
            format!("https://games.iris.to/#/{pin}")
        } else {
            format!("https://games.iris.to/{}", self.path())
        }
    }
    pub fn parse(value: &str) -> Result<Self> {
        let value = value.trim();
        ensure!(
            value.len() <= 1024 && !value.contains(['\\', '\r', '\n', ' ']),
            "Invalid Games address"
        );
        let text = value
            .strip_prefix("iris-games://open/")
            .or_else(|| value.strip_prefix("https://games.iris.to/"))
            .or_else(|| value.strip_prefix("games.iris.to/"))
            .unwrap_or(value);
        let mut a = Self::default();
        let body = text
            .strip_prefix("#/")
            .or_else(|| text.strip_prefix('/'))
            .unwrap_or(text);
        if body.is_empty() {
            return Ok(a);
        }
        let (body, session) = body
            .split_once('#')
            .map_or((body, None), |(b, s)| (b, Some(s)));
        let (path, query) = body.split_once('?').unwrap_or((body, ""));
        let mut path = path.trim_end_matches('/').to_owned();
        for (k, v) in url::form_urlencoded::parse(query.as_bytes()).chain(
            session
                .into_iter()
                .flat_map(|s| url::form_urlencoded::parse(s.as_bytes())),
        ) {
            match k.as_ref() {
                "listing" | "game" | "" if path.is_empty() && !v.is_empty() => {
                    a.play = k != "listing";
                    path = v.into_owned();
                }
                "version" if a.version.is_none() && a.pin.is_none() && v.len() <= 256 => {
                    semver::Version::parse(&v)?;
                    a.version = Some(v.into_owned());
                }
                "join" if a.session.is_none() => {
                    check_join(&v)?;
                    a.session = Some(format!("#join={v}"));
                }
                "world" if a.session.is_none() && check_hex(&v, 32, 64) => {
                    a.session = Some(format!("#world={v}"))
                }
                "save" if a.session.is_none() => a.session = Some(format!("#save={}", pin(&v)?)),
                _ => bail!("Invalid Games link option"),
            }
        }
        let parts: Vec<_> = path.split('/').collect();
        if path.starts_with("nhash1") {
            ensure!(a.pin.is_none() && a.version.is_none(), "Multiple pins");
            a.pin = Some(pin(&path)?);
            a.play = true;
        } else {
            ensure!(
                parts[0].starts_with("npub1") && parts[0].len() == 63,
                "Expected a publisher, game or game hash"
            );
            let key = PublicKey::from_bech32(parts[0])?;
            ensure!(key.to_bech32()? == parts[0], "Invalid publisher");
            a.author = Some(key);
            match parts.as_slice() {
                [_] if !a.play => {}
                [_, name] | [_, name, "play"] if name.len() <= 100 && valid_name(name) => {
                    a.name = Some(name.to_string());
                    a.play |= parts.len() == 3;
                }
                _ => bail!("Invalid game path"),
            }
        }
        ensure!(
            a.play || (a.pin.is_none() && a.version.is_none() && a.session.is_none()),
            "Invalid game options"
        );
        Ok(a)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn follows_games_links_only() {
        let p = nostr::Keys::generate().public_key().to_bech32().unwrap();
        let path = format!("{p}/star-catch");
        let valid_pin = crate::haps::manifest_hash(&"ab".repeat(32)).unwrap();
        assert_eq!(Address::parse(&p).unwrap().path(), p);
        assert_eq!(Address::parse(&path).unwrap().path(), path);
        assert_eq!(
            Address::parse(&format!("https://games.iris.to/{path}/play"))
                .unwrap()
                .canonical_play_url(),
            format!("https://games.iris.to/{path}/play")
        );
        let secret = encode_join_token(&format!("02{}", "a".repeat(64)), &"b".repeat(48)).unwrap();
        assert_eq!(secret.len(), 76);
        for url in [
            format!("https://games.iris.to/{path}/play#join={secret}"),
            format!("https://games.iris.to/#/{path}/play?join={secret}"),
            format!("games.iris.to/?game={path}#join={secret}"),
            format!("iris-games://open/{path}/play#join={secret}"),
            format!("iris-games://open/{path}/play?join={secret}"),
        ] {
            let a = Address::parse(&url).unwrap();
            assert!(a.play);
            assert_eq!(a.path(), path);
            assert_eq!(a.session, Some(format!("#join={secret}")));
        }
        let nhash_join = Address::parse(&format!(
            "https://games.iris.to/#/{valid_pin}?join={secret}"
        ))
        .unwrap();
        assert!(nhash_join.play);
        assert_eq!(nhash_join.pin.as_deref(), Some(valid_pin.as_str()));
        assert_eq!(nhash_join.session, Some(format!("#join={secret}")));
        for bad in [
            format!("https://games.iris.to.evil/#/{p}"),
            format!("{path}/play?relay=wss://example.org"),
            format!("{p}/../foo"),
            format!("{path}/play?nhash=nhash1f"),
            format!("https://games.iris.to/{path}/play?nhash={valid_pin}"),
            format!("https://games.iris.to/#/{path}/play?nhash={valid_pin}&join={secret}"),
            format!("https://games.iris.to/?game={path}&nhash={valid_pin}"),
        ] {
            assert!(Address::parse(&bad).is_err(), "expected invalid: {bad}");
        }
        // Legacy stored links upgrade cleanly to canonical play URLs without secrets.
        assert_eq!(
            normalize_stored_link(&format!(
                "https://games.iris.to/#/{path}/play?nhash={valid_pin}"
            )),
            Some(format!("https://games.iris.to/{path}/play"))
        );
        assert_eq!(
            normalize_stored_link(&format!("https://games.iris.to/{path}/play")),
            Some(format!("https://games.iris.to/{path}/play"))
        );
        assert_eq!(
            normalize_stored_link(&format!("https://games.iris.to/#/{valid_pin}")),
            Some(format!("https://games.iris.to/#/{valid_pin}"))
        );
        assert_eq!(
            normalize_stored_link(&format!("https://games.iris.to/{path}/play#join={secret}")),
            None
        );
        assert!(is_canonical_play_link(&format!(
            "https://games.iris.to/{path}/play"
        )));
        assert!(!is_canonical_play_link(&format!(
            "https://games.iris.to/#/{path}/play?nhash={valid_pin}"
        )));
    }

    #[test]
    fn parses_raw_and_full_invites_for_current_game() {
        let p = nostr::Keys::generate().public_key().to_bech32().unwrap();
        let path = format!("{p}/quake");
        let other = format!("{p}/other");
        let valid_pin = crate::haps::manifest_hash(&"ab".repeat(32)).unwrap();
        let join_val =
            encode_join_token(&format!("02{}", "a".repeat(64)), &"b".repeat(48)).unwrap();
        let raw_join = format!("#join={join_val}");
        let raw_world = format!("#world={}", "c".repeat(48));
        let current = format!("https://games.iris.to/{path}/play");
        let legacy_current = format!("https://games.iris.to/#/{path}/play?nhash={valid_pin}");

        assert_eq!(
            parse_invite(&raw_join, Some(&current)).unwrap(),
            ParsedInvite {
                token: raw_join.clone(),
                same_game: true,
            }
        );
        assert_eq!(
            parse_invite(
                &format!("https://games.iris.to/{path}/play#join={join_val}"),
                Some(&current)
            )
            .unwrap(),
            ParsedInvite {
                token: raw_join.clone(),
                same_game: true,
            }
        );
        assert_eq!(
            parse_invite(
                &format!("https://games.iris.to/{path}/play#join={join_val}"),
                Some(&legacy_current)
            )
            .unwrap(),
            ParsedInvite {
                token: raw_join.clone(),
                same_game: true,
            }
        );
        assert_eq!(
            parse_invite(
                &format!("https://games.iris.to/#/{path}/play?join={join_val}"),
                Some(&current)
            )
            .unwrap(),
            ParsedInvite {
                token: raw_join.clone(),
                same_game: true,
            }
        );
        assert_eq!(
            parse_invite(
                &format!("https://games.iris.to/#/{other}/play?join={join_val}"),
                Some(&current)
            )
            .unwrap(),
            ParsedInvite {
                token: raw_join.clone(),
                same_game: false,
            }
        );
        assert_eq!(
            parse_invite(&raw_world, Some(&current)).unwrap(),
            ParsedInvite {
                token: raw_world.clone(),
                same_game: true,
            }
        );
        assert_eq!(
            parse_invite(&raw_world, None).unwrap(),
            ParsedInvite {
                token: raw_world.clone(),
                same_game: true,
            }
        );
        assert!(parse_invite("#save=nhash1abc", Some(&current)).is_err());
        assert!(parse_invite("", Some(&current)).is_err());
        assert!(parse_invite(&current, Some(&current)).is_err());
    }
}
