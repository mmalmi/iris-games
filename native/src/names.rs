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

pub async fn profiles(reader: &Reader, authors: Vec<PublicKey>) -> HashMap<PublicKey, String> {
    let mut out: HashMap<_, _> = authors
        .into_iter()
        .map(|key| (key, fallback(key)))
        .collect();
    if out.is_empty() {
        return out;
    }
    let filter = Filter::new()
        .kind(Kind::Metadata)
        .authors(out.keys().copied())
        .limit(out.len());
    for event in reader.query(filter).await {
        if let Some(name) = out.get_mut(&event.pubkey)
            && let Ok(data) = serde_json::from_str(&event.content)
            && let Some(profile) = display(&data)
        {
            *name = profile
        }
    }
    out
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
