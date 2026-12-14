//! Translate search input and OS link events into local routes only.
//! A link never supplies a relay, file path, seed, or mirror.
use crate::package::valid_name;
use anyhow::{Context, Result, bail, ensure};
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

fn check_hex(s: &str, lo: usize, hi: usize) -> bool {
    (lo..=hi).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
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
                "nhash" if a.pin.is_none() && a.version.is_none() => a.pin = Some(pin(&v)?),
                "version" if a.version.is_none() && a.pin.is_none() && v.len() <= 256 => {
                    semver::Version::parse(&v)?;
                    a.version = Some(v.into_owned());
                }
                "join" if a.session.is_none() => {
                    let (key, secret) = v.split_once('.').context("Invalid invite")?;
                    ensure!(
                        (key.starts_with("02") || key.starts_with("03"))
                            && check_hex(key, 66, 66)
                            && check_hex(secret, 32, 64),
                        "Invalid invite"
                    );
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
        assert_eq!(Address::parse(&p).unwrap().path(), p);
        assert_eq!(Address::parse(&path).unwrap().path(), path);
        let secret = format!("02{}.{}", "a".repeat(64), "b".repeat(48));
        for url in [
            format!("https://games.iris.to/#/{path}/play?join={secret}"),
            format!("games.iris.to/?game={path}#join={secret}"),
            format!("iris-games://open/{path}/play?join={secret}"),
        ] {
            let a = Address::parse(&url).unwrap();
            assert!(a.play);
            assert_eq!(a.path(), path);
            assert_eq!(a.session, Some(format!("#join={secret}")));
        }
        for bad in [
            format!("https://games.iris.to.evil/#/{p}"),
            format!("{path}/play?relay=wss://example.org"),
            format!("{p}/../foo"),
            format!("{path}/play?nhash=nhash1f"),
        ] {
            assert!(Address::parse(&bad).is_err());
        }
    }
}
