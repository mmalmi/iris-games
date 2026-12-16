// Android guest presence is explicit, ephemeral and limited to the running app.
use crate::settings::Settings;
use anyhow::Result;
use nostr::Keys;
use serde_json::Value;
use std::{path::Path, sync::Mutex};
static STATE: Mutex<Option<Settings>> = Mutex::new(None);

pub(crate) fn signing_keys() -> Option<Keys> {
    let state = STATE.lock().ok()?;
    let settings = state.as_ref()?;
    settings
        .prefs
        .show_presence
        .then(|| settings.signing_keys().ok().flatten())
        .flatten()
}

pub(crate) fn command(root: &Path, input: &str) -> Result<Value> {
    let mut state = STATE
        .lock()
        .map_err(|_| anyhow::anyhow!("Friends unavailable"))?;
    if state.is_none() {
        *state = Some(Settings::open(&root.join("Friends"), true)?);
    }
    let settings = state.as_mut().unwrap();
    settings.social_command(input)
}
