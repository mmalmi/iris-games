// Android guest presence is explicit, ephemeral and limited to the running app.
use crate::{net::roster::Avatar, settings::Settings};
use anyhow::Result;
use nostr::{Event, Keys};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
static STATE: Mutex<Option<Settings>> = Mutex::new(None);

pub(crate) fn signing_keys() -> Option<Keys> {
    let state = STATE.lock().ok()?;
    let settings = state.as_ref()?;
    (settings.prefs.show_presence || settings.profile_edit.revision > 0)
        .then(|| settings.signing_keys().ok().flatten())
        .flatten()
}

pub(crate) fn take_saved_profile() -> Option<(Event, Option<Arc<Avatar>>)> {
    let mut state = STATE.lock().ok()?;
    let settings = state.as_mut()?;
    settings.poll_profile_names();
    settings.take_saved_profile()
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

pub(crate) fn profile_command(root: &Path, input: &str) -> Result<Value> {
    let mut state = STATE
        .lock()
        .map_err(|_| anyhow::anyhow!("Profile unavailable"))?;
    if state.is_none() {
        *state = Some(Settings::open(&root.join("Friends"), true)?);
    }
    let settings = state.as_mut().unwrap();
    settings.poll_profile_names();
    if let Some(payload) = input.strip_prefix("save:") {
        settings.apply(&format!("edit_profile:{payload}"))?;
    }
    let acct = settings.prefs.account();
    Ok(json!({
        "signed_in": acct.is_some(),
        "name": acct.map_or("", |a| a.name.as_str()),
        "picture": acct.map_or("", |a| a.picture.as_str()),
        "saving": settings.profile_edit.saving,
        "status": settings.profile_edit.status,
        "error": settings.profile_edit.error,
        "revision": settings.profile_edit.revision,
    }))
}
