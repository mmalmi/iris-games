//! Signed Nostr package heads identify one publisher, name, release and file manifest.
//! Standalone content-addressed builds use `#/<nhash>`; author play routes always resolve
//! the publisher's latest signed release without unverified `?nhash=` pins.
use crate::{
    address::Address,
    haps,
    package::{Package, label, valid_name},
    social,
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{Event, Filter, Kind, PublicKey, Timestamp, nips::nip19::ToBech32};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, sync::atomic::Ordering};

const TARGET: &str = "iris-game-v1";
struct Listing {
    event: Event,
    name: String,
    payload: String,
    release: Value,
}
fn tag<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    let mut tags = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == key));
    let value = tags.next()?.content()?;
    tags.next().is_none().then_some(value)
}
// A gallery can contain several image tags. Only the first supported
// content hash is needed. Identity and release tags still require uniqueness.
fn cover(tags: &nostr::Tags) -> Option<[u8; 32]> {
    tags.iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == "image"))
        .filter_map(|t| t.content())
        .find_map(crate::covers::digest)
}

#[test]
fn selects_one_pinned_cover_from_a_gallery() {
    let first = format!("https://cdn.iris.to/{}.png", "ab".repeat(32));
    let next = format!("https://cdn.iris.to/{}.webp", "cd".repeat(32));
    let tags = nostr::Tags::parse([
        ["icon", next.as_str()],
        ["image", "https://example.org/cover.png"],
        ["image", first.as_str()],
        ["image", next.as_str()],
    ])
    .unwrap();
    assert_eq!(cover(&tags), Some([0xab; 32]));
}

impl Listing {
    fn select(event: Event, name: String, version: Option<&str>) -> Option<Self> {
        let head: Value = serde_json::from_str(&event.content).ok()?;
        let payload = head["payload"].as_str()?.to_owned();
        let pointers = head["releases"].as_array()?;
        if head["schema"] != "haps.package-head.v1"
            || pointers.len() > 64
            || tag(&event, "haps_head") != Some("1")
            || payload.len() > 190
            || !payload.starts_with("htree://nhash1")
        {
            return None;
        }
        let (_, release) = pointers
            .iter()
            .filter_map(|r| {
                let v = r["version"].as_str()?;
                if version.is_some_and(|want| want != v)
                    || r["target"] != TARGET
                    || r["id"].as_str()?.len() != 64
                    || r["cid"].as_str()?.len() > 132
                {
                    return None;
                }
                Some((semver::Version::parse(v).ok()?, r))
            })
            .max_by(|a, b| a.0.cmp_precedence(&b.0))?;
        Some(Self {
            event,
            name,
            payload,
            release: release.clone(),
        })
    }
    fn title(&self) -> &str {
        tag(&self.event, "name")
            .filter(|s| label(s, 120))
            .unwrap_or(&self.name)
    }
    fn card(&self, publisher: &str, cover: Option<String>) -> Value {
        let title = self.title();
        let head = serde_json::from_str::<Value>(&self.event.content).ok();
        let description = head
            .as_ref()
            .and_then(|v| v["description"].as_str())
            .or_else(|| tag(&self.event, "summary"))
            .filter(|s| label(s, 500))
            .unwrap_or("");
        json!({"title":title,"cover":cover,"publisher":publisher,"objective":description,"path":format!("{}/{}",self.event.pubkey.to_bech32().unwrap(),self.name),"version":self.release["version"]})
    }
    async fn pin(&self, reader: &Reader) -> Result<String> {
        let event: Event = serde_json::from_value(
            haps::json(reader, self.release["cid"].as_str().unwrap(), &self.payload).await?,
        )?;
        ensure!(
            event.kind.as_u16() == 30078
                && event.pubkey == self.event.pubkey
                && event.id.to_hex() == self.release["id"]
                && event.verify().is_ok(),
            "Game release signature mismatch"
        );
        let body: Value = serde_json::from_str(&event.content)?;
        let pkg = &body["package"];
        ensure!(
            body["schema"] == "haps.release.v1"
                && pkg.is_object()
                && pkg["name"] == self.name
                && pkg["version"] == self.release["version"]
                && pkg["target"] == TARGET
                && pkg.get("app").is_none()
                && pkg.get("desktop").is_none()
                && pkg
                    .get("commands")
                    .is_none_or(|v| v.as_object().is_some_and(|m| m.is_empty()))
                && pkg
                    .get("dependencies")
                    .is_none_or(|v| v.as_array().is_some_and(|a| a.is_empty())),
            "Expected a self-contained game release"
        );
        haps::manifest_hash(body["manifest"].as_str().context("Missing game manifest")?)
    }
}

async fn discover(r: &Reader, a: &Address) -> Vec<Listing> {
    let untargeted = a.author.is_none() && a.name.is_none();
    let limit = if untargeted { 80 } else { 40 };
    let mut filter = Filter::new().kind(Kind::from(32267)).limit(limit);
    if let Some(pk) = a.author {
        filter = filter.author(pk);
    }
    filter = match &a.name {
        Some(name) => filter.identifier(name),
        None => filter.hashtag("iris-game"),
    };
    let mut seen = HashSet::new();
    r.query(filter)
        .await
        .into_iter()
        .filter_map(|event| {
            let name = tag(&event, "d")?.to_owned();
            if name.len() > 100 || !valid_name(&name) || !seen.insert((event.pubkey, name.clone()))
            {
                return None;
            }
            Listing::select(event, name, a.version.as_deref())
        })
        .take(limit)
        .collect()
}

pub async fn resolve(
    r: &Reader,
    a: Address,
    library: &Path,
    viewer: Option<PublicKey>,
    discovery_dir: &Path,
) -> Result<Value> {
    let untargeted_store = !a.play && a.author.is_none() && a.name.is_none() && a.pin.is_none();
    let mut games = if a.pin.is_some() {
        vec![]
    } else if untargeted_store {
        let (mut found, social_filter) = tokio::join!(
            discover(r, &a),
            social::load_store_filter(discovery_dir, viewer)
        );
        found.retain(|g| social_filter.is_store_author_allowed(g.event.pubkey));
        let now = Timestamp::now().as_secs();
        let mut ranked = social::diversify_by_publisher(
            found,
            |g| g.event.pubkey.to_hex(),
            |g| g.title().to_owned(),
            |g| {
                social_filter.hot_score(
                    &g.event.pubkey.to_hex(),
                    g.event.created_at.as_secs(),
                    cover(&g.event.tags).is_some(),
                    now,
                )
            },
            |g| g.event.created_at.as_secs(),
        );
        ranked.truncate(40);
        ranked
    } else {
        discover(r, &a).await
    };
    if !a.play {
        let art = games.iter().map(|g| cover(&g.event.tags)).collect();
        let profiles = crate::names::profiles(
            r,
            games
                .iter()
                .map(|g| g.event.pubkey)
                .chain(a.author)
                .collect(),
        );
        let (names, covers) = tokio::join!(profiles, crate::covers::load(r, art));
        let title = if a.name.is_some() {
            "Game details"
        } else if let Some(key) = a.author {
            &names[&key]
        } else {
            "Store"
        };
        return Ok(
            json!({"title":title,"path":a.path(),"games":games.iter().zip(covers).map(|(g,c)|g.card(&names[&g.event.pubkey],c)).collect::<Vec<_>>()}),
        );
    }
    let (pin, files) = if let Some(pin) = &a.pin {
        let files = haps::files(r, pin, None).await?;
        (pin.clone(), files)
    } else {
        let Some(game) = games.pop() else {
            bail!("Game release unavailable")
        };
        r.load_author_blossom_servers(game.event.pubkey).await;
        let pin = game.pin(r).await?;
        if game.event.tags.iter().any(|t| {
            t.as_slice().first().is_some_and(|k| k == "t") && t.content() == Some("iris-game")
        }) {
            r.allow_public_blocks();
        }
        let files = haps::files(r, &pin, Some(&game.payload)).await?;
        (pin, files)
    };
    let pkg = Package::from_files(files)?;
    pkg.install(library)?;
    let link = if a.name.is_some() && a.pin.is_none() {
        format!("https://games.iris.to/{}/play", a.path())
    } else {
        format!("https://games.iris.to/#/{pin}")
    };
    Ok(
        json!({"id":pkg.id,"title":pkg.manifest.title,"manifest":pkg.manifest,"games":[],"link":link,"session":a.session,
        "peerBlocks":r.hits.load(Ordering::Relaxed)}),
    )
}
