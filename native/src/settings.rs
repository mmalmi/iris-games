//! Device profiles never publish metadata. Only public IDs and settings go
//! into the app's data directory. Games receive neither keys nor account IDs.
use crate::friends::{Friends, Requests};
use anyhow::{Context, Result, bail, ensure};
use nostr::{
    Keys, PublicKey, SecretKey,
    nips::nip19::{FromBech32, ToBech32},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[cfg(not(target_os = "android"))]
use zeroize::Zeroizing;

const MAX_PROFILES: usize = 32;
pub const MOUSE_SENSITIVITY_MIN: f32 = 0.1;
pub const MOUSE_SENSITIVITY_MAX: f32 = 3.0;
pub const DEFAULT_MOUSE_SENSITIVITY: f32 = 1.0;

pub fn sanitize_mouse_sensitivity(value: f32) -> f32 {
    if !value.is_finite() {
        return DEFAULT_MOUSE_SENSITIVITY;
    }
    (value.clamp(MOUSE_SENSITIVITY_MIN, MOUSE_SENSITIVITY_MAX) * 100.0).round() / 100.0
}

fn default_mouse_sensitivity() -> f32 {
    DEFAULT_MOUSE_SENSITIVITY
}

fn default_true() -> bool {
    true
}

fn default_mic_mode() -> String {
    "ptt".into()
}

pub fn sanitize_mic_mode(value: &str) -> String {
    if value == "open" {
        "open".into()
    } else {
        "ptt".into()
    }
}

pub fn sanitize_mic_device_id(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        String::new()
    } else {
        trimmed.to_owned()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Profile {
    pub npub: String,
    pub name: String,
}

impl Profile {
    fn new(key: PublicKey) -> Result<Self> {
        Ok(Self {
            npub: key.to_bech32()?,
            name: crate::names::fallback(key),
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct Preferences {
    pub profiles: Vec<Profile>,
    pub selected: Option<String>,
    pub muted: bool,
    pub show_fps: bool,
    #[serde(default)]
    pub show_activity: bool,
    pub disable_peers: bool,
    pub disable_join_notices: bool,
    pub disable_message_notices: bool,
    #[serde(default = "default_true")]
    pub show_presence: bool,
    #[serde(default = "default_true")]
    pub show_on_lan: bool,
    pub requests: Requests,
    #[serde(default = "default_mouse_sensitivity")]
    pub mouse_sensitivity: f32,
    #[serde(default = "default_true")]
    pub hud_chat: bool,
    #[serde(default = "default_true")]
    pub show_overlay_hint: bool,
    #[serde(default = "default_true")]
    pub show_players: bool,
    #[serde(default = "default_true")]
    pub voice_listen: bool,
    #[serde(default = "default_true")]
    pub auto_mute_overmuted: bool,
    #[serde(default)]
    pub voice_speak: bool,
    #[serde(default = "default_true")]
    pub voice_compressor: bool,
    #[serde(default = "default_mic_mode")]
    pub mic_mode: String,
    #[serde(default)]
    pub mic_device_id: String,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub auto_install_updates: bool,
    #[serde(default)]
    pub launch_on_startup: bool,
    #[serde(default = "default_true")]
    pub start_minimized: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            selected: None,
            muted: false,
            show_fps: false,
            show_activity: false,
            disable_peers: false,
            disable_join_notices: false,
            disable_message_notices: false,
            show_presence: true,
            show_on_lan: true,
            requests: Requests::default(),
            mouse_sensitivity: DEFAULT_MOUSE_SENSITIVITY,
            hud_chat: true,
            show_overlay_hint: true,
            show_players: true,
            voice_listen: true,
            auto_mute_overmuted: true,
            voice_speak: false,
            voice_compressor: true,
            mic_mode: "ptt".into(),
            mic_device_id: String::new(),
            auto_check_updates: true,
            auto_install_updates: false,
            launch_on_startup: false,
            start_minimized: true,
        }
    }
}

impl Preferences {
    pub fn load(root: &Path) -> Result<Self> {
        let path = root.join("settings.json");
        let file = match std::fs::File::open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e.into()),
        };
        ensure!(file.metadata()?.len() <= 8192, "Invalid settings file");
        let mut prefs: Self = serde_json::from_reader(file.take(8193))?;
        ensure!(prefs.profiles.len() <= MAX_PROFILES, "Invalid profile list");
        for profile in &mut prefs.profiles {
            let key = PublicKey::from_bech32(&profile.npub)?;
            let existing = profile.name.trim();
            let name = if crate::names::is_valid_display_name(existing) {
                existing.to_owned()
            } else {
                crate::names::fallback(key)
            };
            *profile = Profile {
                npub: key.to_bech32()?,
                name,
            };
        }
        ensure!(
            prefs.selected.is_none() || prefs.account().is_some(),
            "Invalid selection"
        );
        prefs.mouse_sensitivity = sanitize_mouse_sensitivity(prefs.mouse_sensitivity);
        prefs.mic_mode = sanitize_mic_mode(&prefs.mic_mode);
        prefs.mic_device_id = sanitize_mic_device_id(&prefs.mic_device_id);
        Ok(prefs)
    }

    pub fn account(&self) -> Option<&Profile> {
        let selected = self.selected.as_ref()?;
        self.profiles.iter().find(|p| &p.npub == selected)
    }

    pub fn saves(&self, guest: &Path) -> PathBuf {
        match self.account() {
            Some(account) => guest.join(&account.npub),
            None => guest.to_owned(),
        }
    }
}

// Use an isolated, memory-only vault for smoke tests and disposable UI profiles.
// Never fall back to writing secrets in a preferences file.
enum Vault {
    System(Mutex<HashMap<String, Keys>>),
    Temporary(HashMap<String, Keys>),
}

#[cfg(not(target_os = "android"))]
fn entry(npub: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("to.iris.games", npub).context("Could not open your system keychain")
}

impl Vault {
    fn is_temporary(&self) -> bool {
        matches!(self, Self::Temporary(_))
    }

    fn put(&mut self, npub: &str, keys: Keys) -> Result<()> {
        match self {
            Self::Temporary(map) => {
                map.insert(npub.into(), keys);
            }
            #[cfg(not(target_os = "android"))]
            Self::System(cache) => {
                let password = Zeroizing::new(keys.secret_key().to_bech32()?);
                entry(npub)?
                    .set_password(&password)
                    .context("Unlock your system keychain to save a profile")?;
                if let Ok(guard) = cache.get_mut() {
                    guard.insert(npub.into(), keys);
                }
            }
            #[cfg(target_os = "android")]
            Self::System(_) => {
                let _ = (npub, keys);
                bail!("System keychain is unavailable on this platform");
            }
        }
        Ok(())
    }

    fn get(&self, npub: &str) -> Result<Keys> {
        let keys = match self {
            Self::Temporary(map) => map.get(npub).cloned().context("Missing profile")?,
            #[cfg(not(target_os = "android"))]
            Self::System(cache) => {
                if let Ok(guard) = cache.lock()
                    && let Some(cached) = guard.get(npub)
                {
                    cached.clone()
                } else {
                    let raw = Zeroizing::new(
                        entry(npub)?
                            .get_password()
                            .context("Unlock your keychain or sign in again")?,
                    );
                    let parsed =
                        Keys::new(SecretKey::from_bech32(&raw).context("Invalid saved key")?);
                    ensure!(
                        parsed.public_key().to_bech32()? == npub,
                        "Saved key does not match this profile"
                    );
                    if let Ok(mut guard) = cache.lock() {
                        guard.insert(npub.into(), parsed.clone());
                    }
                    parsed
                }
            }
            #[cfg(target_os = "android")]
            Self::System(_) => {
                let _ = npub;
                bail!("System keychain is unavailable on this platform");
            }
        };
        ensure!(
            keys.public_key().to_bech32()? == npub,
            "Saved key does not match this profile"
        );
        Ok(keys)
    }
}

pub struct Settings {
    root: PathBuf,
    pub prefs: Preferences,
    pub friends: Friends,
    vault: Vault,
    resolved_names: Arc<Mutex<HashMap<String, String>>>,
    lookup_started: HashSet<String>,
    pub warning: Option<String>,
}

impl Settings {
    pub fn open(root: &Path, isolated: bool) -> Result<Self> {
        Self::with_vault(
            root,
            if isolated {
                Vault::Temporary(HashMap::new())
            } else {
                Vault::System(Mutex::new(HashMap::new()))
            },
        )
    }

    fn with_vault(root: &Path, vault: Vault) -> Result<Self> {
        let mut settings = Self {
            root: root.into(),
            prefs: Preferences::load(root)?,
            friends: Friends::default(),
            vault,
            resolved_names: Arc::new(Mutex::new(HashMap::new())),
            lookup_started: HashSet::new(),
            warning: None,
        };
        if cfg!(target_os = "android") {
            // A guest identity never survives the Android app process.
            settings.prefs.show_presence = false;
            settings.prefs.profiles.clear();
            settings.prefs.selected = None;
        }
        settings.select_friends_account()?;
        if settings.prefs.selected.is_some()
            && let Err(e) = settings.start_friends()
        {
            settings.warning = Some(e.to_string());
        }
        settings.spawn_profile_name_lookup();
        #[cfg(not(target_os = "android"))]
        if !settings.vault.is_temporary()
            && settings.prefs.launch_on_startup
            && let Err(e) = crate::startup::sync(true, settings.prefs.start_minimized)
        {
            settings.warning.get_or_insert_with(|| e.to_string());
        }
        Ok(settings)
    }

    fn spawn_profile_name_lookup(&mut self) {
        if self.vault.is_temporary() || self.prefs.profiles.is_empty() {
            return;
        }
        let mut targets = Vec::new();
        for profile in &self.prefs.profiles {
            if self.lookup_started.contains(&profile.npub) {
                continue;
            }
            if let Ok(pk) = PublicKey::from_bech32(&profile.npub) {
                self.lookup_started.insert(profile.npub.clone());
                targets.push((profile.npub.clone(), pk));
            }
        }
        if targets.is_empty() {
            return;
        }
        let resolved = self.resolved_names.clone();
        let _ = std::thread::Builder::new()
            .name("iris-profile-names".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                let authors: Vec<PublicKey> = targets.iter().map(|(_, pk)| *pk).collect();
                let events = rt.block_on(crate::net::announce::query_social_lists(&authors, &[0]));
                let mut found = HashMap::new();
                for event in events {
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(&event.content)
                    else {
                        continue;
                    };
                    if let Some(name) = crate::names::display(&value)
                        && let Ok(npub) = event.pubkey.to_bech32()
                    {
                        found.insert(npub, name);
                    }
                }
                if !found.is_empty()
                    && let Ok(mut guard) = resolved.lock()
                {
                    guard.extend(found);
                }
            });
    }

    pub fn poll_profile_names(&mut self) -> bool {
        let pending = {
            let Ok(mut guard) = self.resolved_names.lock() else {
                return false;
            };
            if guard.is_empty() {
                return false;
            }
            std::mem::take(&mut *guard)
        };
        let mut changed = false;
        for profile in &mut self.prefs.profiles {
            if let Some(name) = pending.get(&profile.npub)
                && crate::names::is_valid_display_name(name)
                && profile.name != *name
            {
                profile.name = name.clone();
                changed = true;
            }
        }
        if changed {
            self.friends
                .set_display_name(self.prefs.account().map(|a| a.name.clone()));
            if std::fs::create_dir_all(&self.root).is_ok()
                && let Ok(file) = tempfile::NamedTempFile::new_in(&self.root)
                && serde_json::to_writer(&file, &self.prefs).is_ok()
            {
                let _ = file.persist(self.root.join("settings.json"));
            }
        }
        changed
    }

    fn select_friends_account(&mut self) -> Result<()> {
        let browsing = self.friends.browsing();
        self.friends = Friends::default();
        if let Some(key) = self.prefs.selected.as_deref() {
            self.friends
                .set_account(PublicKey::from_bech32(key)?, &self.root);
        }
        self.friends.configure(&self.prefs);
        self.friends.set_browsing(browsing);
        self.spawn_profile_name_lookup();
        Ok(())
    }

    fn start_friends(&mut self) -> Result<()> {
        let keys = self.signing_keys()?.context("Sign in first.")?;
        self.friends.configure(&self.prefs);
        self.friends.start(keys, self.prefs.show_presence)?;
        self.spawn_profile_name_lookup();
        Ok(())
    }

    pub fn signing_keys(&self) -> Result<Option<Keys>> {
        let Some(selected) = self.prefs.selected.as_deref() else {
            return Ok(None);
        };
        Ok(Some(self.vault.get(selected)?))
    }

    pub fn apply(&mut self, command: &str) -> Result<()> {
        let mut next = self.prefs.clone();
        match command {
            "joins" => next.disable_join_notices = !next.disable_join_notices,
            "messages" => next.disable_message_notices = !next.disable_message_notices,
            "requests" => next.requests = next.requests.next(),
            "requests:everyone" => next.requests = Requests::Everyone,
            "requests:recent" => next.requests = Requests::Recent,
            "requests:off" => next.requests = Requests::Off,
            "presence" => {
                if cfg!(target_os = "android") && next.selected.is_none() {
                    self.apply("create")?;
                    next = self.prefs.clone();
                }
                ensure!(next.selected.is_some(), "Sign in to change online status.");
                next.show_presence = !next.show_presence;
            }
            "presence:online" => {
                if cfg!(target_os = "android") && next.selected.is_none() {
                    self.apply("create")?;
                    next = self.prefs.clone();
                }
                ensure!(next.selected.is_some(), "Sign in to change online status.");
                next.show_presence = true;
            }
            "presence:invisible" => {
                ensure!(next.selected.is_some(), "Sign in to change online status.");
                next.show_presence = false;
            }
            "lan_presence" => next.show_on_lan = !next.show_on_lan,
            "sound" => next.muted = !next.muted,
            "fps" => next.show_fps = !next.show_fps,
            "activity" => next.show_activity = !next.show_activity,
            "hud_chat" => next.hud_chat = !next.hud_chat,
            "overlay_hint" => next.show_overlay_hint = !next.show_overlay_hint,
            "show_players" => next.show_players = !next.show_players,
            "voice_listen" => next.voice_listen = !next.voice_listen,
            "auto_mute_overmuted" => next.auto_mute_overmuted = !next.auto_mute_overmuted,
            "voice_speak" => next.voice_speak = !next.voice_speak,
            "voice_compressor" => next.voice_compressor = !next.voice_compressor,
            "mic_mode" => {
                next.mic_mode = if next.mic_mode == "open" {
                    "ptt".into()
                } else {
                    "open".into()
                };
            }
            "mic_mode:ptt" => next.mic_mode = "ptt".into(),
            "mic_mode:open" => next.mic_mode = "open".into(),
            _ if command.starts_with("mic_device:") => {
                next.mic_device_id = sanitize_mic_device_id(&command[11..]);
            }
            "peers" => next.disable_peers = !next.disable_peers,
            "auto_check_updates" => next.auto_check_updates = !next.auto_check_updates,
            "auto_install_updates" => next.auto_install_updates = !next.auto_install_updates,
            "launch_on_startup" => next.launch_on_startup = !next.launch_on_startup,
            "start_minimized" => next.start_minimized = !next.start_minimized,
            "signout" => next.selected = None,
            _ if command.starts_with("sensitivity:") => {
                let value: f32 = command[12..]
                    .trim()
                    .parse()
                    .ok()
                    .filter(|v: &f32| v.is_finite())
                    .context("Invalid mouse sensitivity")?;
                next.mouse_sensitivity = sanitize_mouse_sensitivity(value);
            }
            _ if command.starts_with("select:") => {
                let npub = &command[7..];
                ensure!(
                    next.profiles.iter().any(|p| p.npub == npub),
                    "Unknown profile"
                );
                self.vault.get(npub)?;
                next.selected = Some(npub.into());
            }
            _ => {
                let keys = if command == "create" {
                    Keys::generate()
                } else if let Some(raw) = command.strip_prefix("import:") {
                    let key = raw.trim();
                    ensure!(
                        key.len() == 63 && key.starts_with("nsec1"),
                        "Enter a Nostr secret key starting with nsec1"
                    );
                    Keys::new(
                        SecretKey::from_bech32(key)
                            .map_err(|_| anyhow::anyhow!("Check your secret key"))?,
                    )
                } else {
                    bail!("Unknown settings action")
                };
                let profile = Profile::new(keys.public_key())?;
                next.profiles.retain(|p| p.npub != profile.npub);
                ensure!(next.profiles.len() < MAX_PROFILES, "Profile limit reached");
                self.vault.put(&profile.npub, keys)?;
                next.selected = Some(profile.npub.clone());
                next.profiles.insert(0, profile);
            }
        }
        let switch = self.prefs.selected != next.selected;
        let keys = if next.selected.is_some() && (switch || !self.friends.enabled()) {
            let npub = next.selected.as_deref().unwrap();
            Some(self.vault.get(npub)?)
        } else {
            None
        };
        #[cfg(not(target_os = "android"))]
        let startup_changed = next.launch_on_startup != self.prefs.launch_on_startup
            || (next.launch_on_startup && next.start_minimized != self.prefs.start_minimized);
        #[cfg(not(target_os = "android"))]
        if startup_changed && !self.vault.is_temporary() {
            crate::startup::sync(next.launch_on_startup, next.start_minimized)?;
        }
        std::fs::create_dir_all(&self.root)?;
        let file = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(&file, &next)?;
        file.persist(self.root.join("settings.json"))?;
        self.prefs = next;
        if switch {
            self.select_friends_account()?;
        }
        self.warning = None;
        self.friends.configure(&self.prefs);
        if let Some(keys) = keys {
            self.friends.start(keys, self.prefs.show_presence)?;
        } else if self.prefs.selected.is_none() {
            self.friends.stop();
        } else {
            self.friends.set_online(self.prefs.show_presence);
        }
        self.spawn_profile_name_lookup();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_launch_is_guest_without_keychain_and_sign_out_survives_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let guest = dir.path().join("saves");
        let mut s = Settings::open(dir.path(), true)?;
        assert!(s.prefs.account().is_none());
        assert!(s.prefs.profiles.is_empty());
        assert_eq!(s.prefs.saves(&guest), guest);
        assert!(!dir.path().join("settings.json").exists());

        s.apply("create")?;
        let first = s.prefs.account().unwrap().clone();
        assert_eq!(
            first.name,
            crate::names::fallback(PublicKey::from_bech32(&first.npub)?)
        );
        s.apply("sound")?;
        s.apply("peers")?;
        let mut s = Settings::with_vault(dir.path(), s.vault)?;
        assert_eq!(s.prefs.saves(&guest), guest.join(&first.npub));
        assert!(s.prefs.muted && s.prefs.disable_peers);
        s.apply("create")?;
        assert_ne!(s.prefs.saves(&guest), guest.join(&first.npub));
        s.apply("signout")?;
        let mut s = Settings::with_vault(dir.path(), s.vault)?;
        assert!(s.prefs.account().is_none());
        assert_eq!(s.prefs.saves(&guest), guest);
        assert_eq!(s.prefs.profiles.len(), 2);
        s.apply(&format!("select:{}", first.npub))?;
        assert_eq!(s.prefs.saves(&guest), guest.join(&first.npub));
        Ok(())
    }

    #[test]
    fn import_is_private_and_never_treats_a_public_key_as_a_login() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        let keys = Keys::generate();
        let secret = keys.secret_key().to_bech32()?;
        let npub = keys.public_key().to_bech32()?;
        for invalid in [&npub[..], "nsec1invalid", "../saves"] {
            assert!(s.apply(&format!("import:{invalid}")).is_err());
            assert!(s.apply(&format!("select:{invalid}")).is_err());
        }
        for _ in 0..2 {
            s.apply(&format!("import:{secret}"))?;
        }
        assert_eq!(s.prefs.profiles.len(), 1);
        assert_eq!(s.prefs.account().unwrap().npub, npub);
        let text = std::fs::read_to_string(dir.path().join("settings.json"))?;
        assert!(!text.contains("nsec") && !text.contains(&keys.secret_key().to_secret_hex()));
        let mut locked = Settings::open(dir.path(), true)?;
        assert!(locked.apply(&format!("select:{npub}")).is_err());
        Ok(())
    }

    #[test]
    fn mouse_sensitivity_defaults_clamps_persists_and_rejects_invalid() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        assert_eq!(s.prefs.mouse_sensitivity, DEFAULT_MOUSE_SENSITIVITY);
        assert!(s.apply("sensitivity:nope").is_err());
        assert!(s.apply("sensitivity:NaN").is_err());
        s.apply("sensitivity:0.65")?;
        assert!((s.prefs.mouse_sensitivity - 0.65).abs() < 1e-6);
        let reloaded = Settings::open(dir.path(), true)?;
        assert!((reloaded.prefs.mouse_sensitivity - 0.65).abs() < 1e-6);
        s.apply("sensitivity:0.01")?;
        assert!((s.prefs.mouse_sensitivity - MOUSE_SENSITIVITY_MIN).abs() < 1e-6);
        s.apply("sensitivity:99")?;
        assert!((s.prefs.mouse_sensitivity - MOUSE_SENSITIVITY_MAX).abs() < 1e-6);
        std::fs::write(dir.path().join("settings.json"), r#"{"muted":true}"#)?;
        let legacy = Settings::open(dir.path(), true)?;
        assert!(legacy.prefs.muted);
        assert!(!legacy.prefs.show_fps);
        assert!(!legacy.prefs.show_activity);
        assert!(legacy.prefs.auto_check_updates);
        assert!(!legacy.prefs.auto_install_updates);
        assert!(!legacy.prefs.launch_on_startup);
        assert!(legacy.prefs.start_minimized);
        assert_eq!(legacy.prefs.mouse_sensitivity, DEFAULT_MOUSE_SENSITIVITY);
        s.apply("fps")?;
        assert!(s.prefs.show_fps);
        s.apply("activity")?;
        assert!(s.prefs.show_activity);
        assert!(s.prefs.show_players);
        assert!(s.prefs.auto_mute_overmuted);
        assert!(s.prefs.voice_compressor);
        assert!(s.prefs.auto_check_updates);
        assert!(!s.prefs.auto_install_updates);
        assert!(!s.prefs.launch_on_startup);
        assert!(s.prefs.start_minimized);
        assert!(s.prefs.show_on_lan);
        s.apply("lan_presence")?;
        assert!(!s.prefs.show_on_lan);
        s.apply("show_players")?;
        s.apply("auto_mute_overmuted")?;
        s.apply("voice_compressor")?;
        s.apply("auto_check_updates")?;
        s.apply("auto_install_updates")?;
        s.apply("launch_on_startup")?;
        s.apply("start_minimized")?;
        assert!(!s.prefs.show_players);
        assert!(!s.prefs.auto_mute_overmuted);
        assert!(!s.prefs.voice_compressor);
        assert!(!s.prefs.auto_check_updates);
        assert!(s.prefs.auto_install_updates);
        assert!(s.prefs.launch_on_startup);
        assert!(!s.prefs.start_minimized);
        let reloaded_fps = Settings::open(dir.path(), true)?;
        assert!(reloaded_fps.prefs.show_fps);
        assert!(reloaded_fps.prefs.show_activity);
        assert!(!reloaded_fps.prefs.show_players);
        assert!(!reloaded_fps.prefs.auto_mute_overmuted);
        assert!(!reloaded_fps.prefs.voice_compressor);
        assert!(!reloaded_fps.prefs.auto_check_updates);
        assert!(reloaded_fps.prefs.auto_install_updates);
        assert!(reloaded_fps.prefs.launch_on_startup);
        assert!(!reloaded_fps.prefs.start_minimized);
        Ok(())
    }

    #[test]
    fn resolved_profile_names_persist_across_reload() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut s = Settings::open(dir.path(), true)?;
        s.apply("create")?;
        let npub = s.prefs.selected.clone().unwrap();
        s.resolved_names
            .lock()
            .unwrap()
            .insert(npub.clone(), "Sirius".into());
        assert!(s.poll_profile_names());
        assert_eq!(s.prefs.account().unwrap().name, "Sirius");
        let reloaded = Settings::open(dir.path(), true)?;
        assert_eq!(reloaded.prefs.account().unwrap().name, "Sirius");
        Ok(())
    }
}
