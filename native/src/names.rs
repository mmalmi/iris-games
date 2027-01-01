//! Keep anonymous display names consistent with Iris Kit's coolName (MIT).
//! The word lists come from @iris/svelte-ui/src/profile.ts pinned in pnpm-lock.yaml.
use crate::{package::label, store::Reader};
use nostr::{Filter, Kind, PublicKey};
use std::collections::HashMap;

const ADJECTIVES: &[&str] = &[
    "Amber",
    "Analog",
    "Arcane",
    "Astral",
    "Aurora",
    "Azure",
    "Blissful",
    "Blooming",
    "Bold",
    "Bright",
    "Brilliant",
    "Calm",
    "Celestial",
    "Charming",
    "Clear",
    "Clever",
    "Cosmic",
    "Crimson",
    "Crystal",
    "Curious",
    "Daring",
    "Deep",
    "Dreamy",
    "Electric",
    "Emerald",
    "Ethereal",
    "Fabled",
    "Feral",
    "Festival",
    "Floating",
    "Fluent",
    "Free",
    "Friendly",
    "Gentle",
    "Glowing",
    "Golden",
    "Graceful",
    "Harmonic",
    "Hidden",
    "Honey",
    "Infinite",
    "Kind",
    "Laughing",
    "Liminal",
    "Lucid",
    "Lunar",
    "Lush",
    "Magnetic",
    "Mellow",
    "Mercury",
    "Midnight",
    "Mirrored",
    "Mystic",
    "Neon",
    "Nimble",
    "Noble",
    "Northern",
    "Nova",
    "Opal",
    "Open",
    "Pacific",
    "Patient",
    "Pearl",
    "Playful",
    "Polished",
    "Prismatic",
    "Quiet",
    "Radiant",
    "Restless",
    "River",
    "Ruby",
    "Saffron",
    "Secret",
    "Serene",
    "Signal",
    "Silver",
    "Solar",
    "Sparkling",
    "Spiral",
    "Stellar",
    "Still",
    "Stormy",
    "Sunny",
    "Swift",
    "Tender",
    "Verdant",
    "Velvet",
    "Vivid",
    "Warm",
    "Wandering",
    "Wild",
    "Wise",
    "Witty",
    "Wonder",
    "Zephyr",
];
const NOUNS: &[&str] = &[
    "Anchor",
    "Archive",
    "Atlas",
    "Aurora",
    "Beacon",
    "Bloom",
    "Bridge",
    "Canvas",
    "Cascade",
    "Cipher",
    "Circuit",
    "Cloud",
    "Comet",
    "Compass",
    "Constellation",
    "Cove",
    "Daydream",
    "Drift",
    "Echo",
    "Ember",
    "Field",
    "Festival",
    "Flame",
    "Flux",
    "Forest",
    "Forge",
    "Fountain",
    "Garden",
    "Glacier",
    "Halo",
    "Harbor",
    "Harmony",
    "Hearth",
    "Horizon",
    "Lantern",
    "Library",
    "Lighthouse",
    "Lagoon",
    "Labyrinth",
    "Meadow",
    "Melody",
    "Mirage",
    "Mosaic",
    "Nebula",
    "Nimbus",
    "Nova",
    "Oasis",
    "Opal",
    "Orbit",
    "Orchard",
    "Paradox",
    "Pearl",
    "Planet",
    "Portal",
    "Prism",
    "Pulse",
    "Quartz",
    "Quest",
    "Radiance",
    "Rain",
    "Reef",
    "Riddle",
    "Ripple",
    "River",
    "Sanctuary",
    "Satellite",
    "Serenade",
    "Signal",
    "Solstice",
    "Spark",
    "Spectrum",
    "Spiral",
    "Starlight",
    "Station",
    "Studio",
    "Summit",
    "Sunrise",
    "Tempo",
    "Thread",
    "Tide",
    "Trail",
    "Valley",
    "Velvet",
    "Voyager",
    "Vortex",
    "Wave",
    "Wonder",
    "Zenith",
];

pub fn fallback(key: PublicKey) -> String {
    let mut first = 0x811c9dc5u32;
    let mut second = 0x85ebca6bu32;
    for byte in key.to_hex().bytes() {
        first = (first ^ u32::from(byte)).wrapping_mul(16777619);
        second = (second ^ u32::from(byte)).wrapping_mul(2246822519);
    }
    format!(
        "{} {}",
        ADJECTIVES[first as usize % ADJECTIVES.len()],
        NOUNS[second as usize % NOUNS.len()]
    )
}

pub(crate) fn is_valid_display_name(name: &str) -> bool {
    let trimmed = name.trim();
    label(trimmed, 50)
        && !trimmed.to_lowercase().contains("npub1")
        && !trimmed.to_lowercase().contains("nhash1")
        && !(trimmed.len() == 64 && trimmed.bytes().all(|c| c.is_ascii_hexdigit()))
}

pub(crate) fn display(value: &serde_json::Value) -> Option<String> {
    ["display_name", "displayName", "name", "username"]
        .into_iter()
        .filter_map(|field| value[field].as_str().map(str::trim))
        .find(|name| is_valid_display_name(name))
        .map(str::to_owned)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileMeta {
    pub name: String,
    pub picture: Option<String>,
}

fn apply_profile_events(
    mut out: HashMap<PublicKey, ProfileMeta>,
    events: Vec<nostr::Event>,
) -> HashMap<PublicKey, ProfileMeta> {
    let now = nostr::Timestamp::now().as_secs();
    let mut latest: HashMap<PublicKey, (nostr::Timestamp, std::cmp::Reverse<nostr::EventId>)> =
        HashMap::new();
    for event in events {
        if !out.contains_key(&event.pubkey)
            || event.content.len() > 65_536
            || event.created_at.as_secs() > now.saturating_add(300)
        {
            continue;
        }
        let version = (event.created_at, std::cmp::Reverse(event.id));
        if latest
            .get(&event.pubkey)
            .is_some_and(|prev| *prev >= version)
        {
            continue;
        }
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&event.content) else {
            continue;
        };
        latest.insert(event.pubkey, version);
        if let Some(meta) = out.get_mut(&event.pubkey) {
            meta.name = display(&data).unwrap_or_else(|| fallback(event.pubkey));
            meta.picture = data["picture"]
                .as_str()
                .or_else(|| data["image"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
    }
    out
}

pub async fn profile_metas(
    reader: &Reader,
    authors: Vec<PublicKey>,
) -> HashMap<PublicKey, ProfileMeta> {
    let out: HashMap<PublicKey, ProfileMeta> = authors
        .into_iter()
        .map(|key| {
            (
                key,
                ProfileMeta {
                    name: fallback(key),
                    picture: None,
                },
            )
        })
        .collect();
    if out.is_empty() {
        return out;
    }
    let filter = Filter::new()
        .kind(Kind::Metadata)
        .authors(out.keys().copied())
        .limit((out.len() * 4).clamp(4, 128));
    apply_profile_events(out, reader.query(filter).await)
}

pub async fn profiles(reader: &Reader, authors: Vec<PublicKey>) -> HashMap<PublicKey, String> {
    profile_metas(reader, authors)
        .await
        .into_iter()
        .map(|(key, meta)| (key, meta.name))
        .collect()
}

pub async fn profiles_cached(
    reader: &Reader,
    authors: Vec<PublicKey>,
) -> HashMap<PublicKey, String> {
    let out: HashMap<PublicKey, ProfileMeta> = authors
        .into_iter()
        .map(|key| {
            (
                key,
                ProfileMeta {
                    name: fallback(key),
                    picture: None,
                },
            )
        })
        .collect();
    if out.is_empty() {
        return HashMap::new();
    }
    let filter = Filter::new()
        .kind(Kind::Metadata)
        .authors(out.keys().copied())
        .limit((out.len() * 4).clamp(4, 128));
    apply_profile_events(out, reader.query_cached(filter).await)
        .into_iter()
        .map(|(key, meta)| (key, meta.name))
        .collect()
}

#[test]
fn uses_a_name_in_place_of_a_key() {
    assert_eq!(
        display(&serde_json::json!({"display_name":"npub1abcdef","name":"Maya"})).as_deref(),
        Some("Maya")
    );
    assert_eq!(
        display(&serde_json::json!({"displayName":"Sirius"})).as_deref(),
        Some("Sirius")
    );
    assert_eq!(
        display(&serde_json::json!({"username":"mira"})).as_deref(),
        Some("mira")
    );
    assert_eq!(display(&serde_json::json!({"name":"81".repeat(32)})), None);
    assert_eq!(
        fallback(PublicKey::parse(&"12".repeat(32)).unwrap()),
        "Spiral Rain"
    );
}
