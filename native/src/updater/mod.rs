//! Shared in-app desktop updater powered by `hashtree-updater`.
//!
//! Resolves signed Haps releases (`haps://.../iris-games`) over Nostr relays
//! and optional FIPS peers, tracks durable rollback watermarks, downloads
//! verified files with progress, delegates Haps-managed installs to `haps`,
//! and performs atomic standalone upgrades with post-exit relaunch.
mod install;
mod transport;

use anyhow::{Result, anyhow};
use hashtree_updater::{
    DownloadCallback, DownloadEvent, UpdateAutoCheckPolicy, UpdateCheck, UpdateRef, UpdateTarget,
    display_manifest_tag, update_ref_from_override,
};
use nostr::Event;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, atomic::AtomicBool},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use install::{InstallError, InstallRoute, Relaunch};
use transport::TransportConfig;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const HAPS_UPDATE_REF: &str =
    "haps://npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-games";
pub const APPSTORE_URL: &str = "https://appstore.iris.to/#/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-games";

const DEFAULT_AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const DEFAULT_MANIFEST_TIMEOUT: Duration = Duration::from_secs(4);
const DEFAULT_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const UPDATED_NOTICE_DURATION: Duration = Duration::from_secs(20);
const PROGRESS_THROTTLE: Duration = Duration::from_millis(120);

const WATERMARK_FILE: &str = "watermark.json";
const PENDING_FILE: &str = "pending.json";
const STATUS_FILE: &str = "status.json";

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStep {
    Idle,
    Checking,
    UpToDate,
    Available,
    Fetching,
    Downloading,
    Verifying,
    Installing,
    Restarting,
    Updated,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateFailure {
    CheckFailed,
    NoAppForComputer,
    DownloadFailed,
    AuditRequired,
    InstallFailed,
    NoPermission,
    DidNotFinish,
}

impl UpdateFailure {
    fn during_install(self) -> bool {
        !matches!(self, Self::CheckFailed | Self::NoAppForComputer)
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    pub step: UpdateStep,
    pub current_version: String,
    pub version: String,
    pub status: String,
    pub detail: Option<String>,
    pub progress: Option<f64>,
    pub busy: bool,
    pub show_banner: bool,
    pub can_check: bool,
    pub can_dismiss: bool,
    pub action_label: Option<String>,
    pub secondary_action_label: Option<String>,
    pub quit_to_finish: bool,
    pub last_checked_secs: Option<u64>,
    pub diagnostic: Option<String>,
    pub haps_managed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Stage {
    Idle,
    Checking,
    UpToDate,
    Available {
        version: String,
    },
    Fetching {
        version: String,
    },
    Downloading {
        version: String,
        downloaded: u64,
        total: Option<u64>,
    },
    Verifying {
        version: String,
    },
    Installing {
        version: String,
    },
    Restarting {
        version: String,
    },
    Updated {
        version: String,
    },
    Failed {
        version: Option<String>,
        failure: UpdateFailure,
        context: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Activity {
    Idle,
    AutoCheck,
    ManualCheck,
    Installing,
}

#[derive(Serialize, Deserialize)]
struct PendingUpdate {
    version: String,
    from_version: String,
    started_at: u64,
}

#[derive(Serialize, Deserialize)]
struct SavedStatus {
    checked_at: u64,
    available_version: Option<String>,
}

#[derive(Clone)]
pub(crate) struct UpdaterConfig {
    pub current_version: String,
    pub root_dir: PathBuf,
    pub state_dir: PathBuf,
    pub app_path: Option<PathBuf>,
    pub update_ref_override: Option<String>,
    pub auto_check_interval: Duration,
    pub manifest_timeout: Duration,
    pub download_timeout: Duration,
    pub notice_duration: Duration,
    pub relaunch: Relaunch,
    pub allow_auto_checks: bool,
}

impl UpdaterConfig {
    fn production(root_dir: PathBuf, app_path: Option<PathBuf>, isolated: bool) -> Self {
        let state_dir = root_dir.join("Updates");
        let has_ref_override = std::env::var("IRIS_GAMES_UPDATE_REF")
            .ok()
            .is_some_and(|v| !v.trim().is_empty());
        let auto_check_interval = std::env::var("IRIS_GAMES_UPDATE_POLL_SECONDS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|secs| *secs > 0)
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_AUTO_CHECK_INTERVAL);
        let manifest_timeout = std::env::var("IRIS_GAMES_UPDATE_WINDOW_MS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|ms| (100..=30_000).contains(ms))
            .map(Duration::from_millis)
            .unwrap_or(DEFAULT_MANIFEST_TIMEOUT);
        let current_version = std::env::var("IRIS_GAMES_UPDATE_CURRENT_VERSION")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| CURRENT_VERSION.to_owned());
        Self {
            current_version,
            root_dir,
            state_dir,
            app_path,
            update_ref_override: None,
            auto_check_interval,
            manifest_timeout,
            download_timeout: DEFAULT_DOWNLOAD_TIMEOUT,
            notice_duration: UPDATED_NOTICE_DURATION,
            relaunch: Relaunch::default(),
            allow_auto_checks: !isolated || has_ref_override,
        }
    }
}

struct State {
    stage: Stage,
    activity: Activity,
    policy: UpdateAutoCheckPolicy,
    available_version: Option<String>,
    verified_check: Option<(UpdateRef, UpdateCheck)>,
    dismissed_version: Option<String>,
    auto_install_attempted: Option<String>,
    last_checked_secs: Option<u64>,
    diagnostic: Option<String>,
    revision: u64,
    last_reported_revision: u64,
    updated_notice_until: Option<Instant>,
    attempt: u64,
}

struct Inner {
    config: UpdaterConfig,
    state: Mutex<State>,
}

/// Thread-safe handle owned by a native shell (macOS AppKit/SwiftUI or desktop SDL3).
#[derive(Clone)]
pub struct AppUpdater {
    inner: Arc<Inner>,
}

impl AppUpdater {
    pub fn new(root_dir: PathBuf, app_path: Option<PathBuf>, isolated: bool) -> Self {
        Self::with_config(UpdaterConfig::production(root_dir, app_path, isolated))
    }

    pub(crate) fn with_config(config: UpdaterConfig) -> Self {
        let mut stage = Stage::Idle;
        let mut updated_notice_until = None;
        let mut diagnostic = None;

        if let Some(pending) = load_pending(&config.state_dir) {
            clear_pending(&config.state_dir);
            if version_reached(&config.current_version, &pending.version)
                || config.current_version != pending.from_version
            {
                stage = Stage::Updated {
                    version: pending.version,
                };
                updated_notice_until = Some(Instant::now() + config.notice_duration);
            } else {
                stage = Stage::Failed {
                    version: Some(pending.version),
                    failure: UpdateFailure::DidNotFinish,
                    context: Some(format!("v{}", config.current_version)),
                };
                diagnostic = Some(format!(
                    "app restarted still on version {}",
                    config.current_version
                ));
            }
        }

        let last_checked_secs = load_status(&config.state_dir).map(|s| s.checked_at);
        let policy = UpdateAutoCheckPolicy::new(config.auto_check_interval);

        let state = State {
            stage,
            activity: Activity::Idle,
            policy,
            available_version: None,
            verified_check: None,
            dismissed_version: None,
            auto_install_attempted: None,
            last_checked_secs,
            diagnostic,
            revision: 1,
            last_reported_revision: 0,
            updated_notice_until,
            attempt: 0,
        };
        Self {
            inner: Arc::new(Inner {
                config,
                state: Mutex::new(state),
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn view(&self) -> UpdateView {
        let mut state = self.lock();
        state.last_reported_revision = state.revision;
        build_view(&state, &self.inner.config)
    }

    /// Advance timers, start automatic checks/installs when allowed, and return
    /// `(changed, view)`. Returns `changed = false` in O(1) when nothing changed.
    pub fn poll(
        &self,
        auto_check: bool,
        auto_install: bool,
        use_peers: bool,
        playing_game: bool,
    ) -> (bool, UpdateView) {
        let now = Instant::now();
        let mut trigger_check = false;
        let mut trigger_install = false;

        {
            let mut state = self.lock();
            if let Some(until) = state.updated_notice_until
                && now >= until
                && matches!(state.stage, Stage::Updated { .. })
            {
                state.stage = Stage::UpToDate;
                state.updated_notice_until = None;
                state.revision = state.revision.wrapping_add(1);
            }

            if !auto_install {
                // Allow a fresh auto-install attempt if the user later re-enables it.
                state.auto_install_attempted = None;
            }

            if state.activity == Activity::Idle {
                let can_auto_install = auto_install
                    && !playing_game
                    && matches!(state.stage, Stage::Available { .. })
                    && state.available_version.as_ref().is_some_and(|v| {
                        state.dismissed_version.as_deref() != Some(v.as_str())
                            && state.auto_install_attempted.as_deref() != Some(v.as_str())
                    });
                if can_auto_install {
                    if let Some(ver) = state.available_version.clone() {
                        state.auto_install_attempted = Some(ver);
                        trigger_install = true;
                    }
                } else if self.inner.config.allow_auto_checks
                    && state.policy.should_start_check(auto_check, now)
                {
                    trigger_check = true;
                }
            }
        }

        if trigger_install {
            self.install(use_peers);
        } else if trigger_check {
            self.start_check(false, auto_install, use_peers, playing_game);
        }

        let mut state = self.lock();
        let changed = state.revision != state.last_reported_revision;
        state.last_reported_revision = state.revision;
        (changed, build_view(&state, &self.inner.config))
    }

    pub fn check_now(&self, auto_install: bool, use_peers: bool, playing_game: bool) -> UpdateView {
        {
            let mut state = self.lock();
            state.dismissed_version = None;
            state.auto_install_attempted = None;
            state.policy.note_manual_check_started(Instant::now());
        }
        self.start_check(true, auto_install, use_peers, playing_game);
        self.view()
    }

    pub fn install(&self, use_peers: bool) -> UpdateView {
        let (version, attempt) = {
            let mut state = self.lock();
            if state.activity == Activity::Installing {
                return build_view(&state, &self.inner.config);
            }
            let Some(version) = state.available_version.clone() else {
                return build_view(&state, &self.inner.config);
            };
            state.activity = Activity::Installing;
            state.dismissed_version = None;
            state.attempt = state.attempt.wrapping_add(1);
            state.stage = Stage::Fetching {
                version: version.clone(),
            };
            state.revision = state.revision.wrapping_add(1);
            (version, state.attempt)
        };

        let this = self.clone();
        let thread_version = version.clone();
        if let Err(err) = thread::Builder::new()
            .name("iris-games-update-install".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || this.run_install(thread_version, attempt, use_peers))
        {
            self.fail(
                attempt,
                Some(version),
                UpdateFailure::InstallFailed,
                None,
                err.to_string(),
            );
        }
        self.view()
    }

    pub fn perform_action(
        &self,
        auto_install: bool,
        use_peers: bool,
        playing_game: bool,
    ) -> UpdateView {
        let should_check = {
            let state = self.lock();
            match &state.stage {
                Stage::Failed {
                    version, failure, ..
                } => {
                    state.available_version.is_none()
                        || (!failure.during_install() && version.is_none())
                }
                Stage::Idle | Stage::UpToDate => true,
                _ => false,
            }
        };
        if should_check {
            self.check_now(auto_install, use_peers, playing_game)
        } else {
            self.install(use_peers)
        }
    }

    pub fn perform_secondary_action(&self) -> UpdateView {
        let _ = install::open_url(APPSTORE_URL);
        self.view()
    }

    pub fn dismiss_banner(&self) -> UpdateView {
        let mut state = self.lock();
        match &state.stage {
            Stage::Available { version } => {
                state.dismissed_version = Some(version.clone());
                state.revision = state.revision.wrapping_add(1);
            }
            Stage::Updated { .. } => {
                state.stage = Stage::UpToDate;
                state.updated_notice_until = None;
                state.revision = state.revision.wrapping_add(1);
            }
            Stage::Failed { version, .. } => {
                if let Some(ver) = version.clone() {
                    state.dismissed_version = Some(ver);
                } else {
                    state.stage = Stage::Idle;
                }
                state.revision = state.revision.wrapping_add(1);
            }
            _ => {}
        }
        state.last_reported_revision = state.revision;
        build_view(&state, &self.inner.config)
    }

    fn start_check(&self, manual: bool, auto_install: bool, use_peers: bool, playing_game: bool) {
        let attempt = {
            let mut state = self.lock();
            match state.activity {
                Activity::Installing => return,
                Activity::ManualCheck => return,
                Activity::AutoCheck => {
                    if manual {
                        state.activity = Activity::ManualCheck;
                        state.stage = Stage::Checking;
                        state.revision = state.revision.wrapping_add(1);
                    }
                    return;
                }
                Activity::Idle => {
                    state.attempt = state.attempt.wrapping_add(1);
                    state.activity = if manual {
                        Activity::ManualCheck
                    } else {
                        Activity::AutoCheck
                    };
                    if manual {
                        state.stage = Stage::Checking;
                        state.revision = state.revision.wrapping_add(1);
                    }
                    state.attempt
                }
            }
        };

        let this = self.clone();
        if let Err(err) = thread::Builder::new()
            .name("iris-games-update-check".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || this.run_check(attempt, auto_install, use_peers, playing_game))
        {
            self.fail(
                attempt,
                None,
                UpdateFailure::CheckFailed,
                None,
                err.to_string(),
            );
        }
    }

    fn resolve_reference(&self) -> Result<(UpdateRef, bool)> {
        let has_override = self.inner.config.update_ref_override.is_some()
            || std::env::var("IRIS_GAMES_UPDATE_REF")
                .ok()
                .is_some_and(|v| !v.trim().is_empty());
        let reference = update_ref_from_override(
            self.inner.config.update_ref_override.as_deref(),
            Some("IRIS_GAMES_UPDATE_REF"),
            HAPS_UPDATE_REF,
        )
        .map_err(|e| anyhow!("{e}"))?;
        Ok((reference, has_override))
    }

    fn transport_config(&self, use_peers: bool) -> TransportConfig {
        TransportConfig::from_env(
            Some(self.inner.config.root_dir.join("Blocks")),
            use_peers,
            self.inner.config.manifest_timeout,
            self.inner.config.download_timeout,
        )
    }

    fn run_check(self, attempt: u64, auto_install: bool, use_peers: bool, playing_game: bool) {
        let reference = match self.resolve_reference() {
            Ok((reference, _)) => reference,
            Err(err) => {
                self.fail(
                    attempt,
                    None,
                    UpdateFailure::CheckFailed,
                    None,
                    format!("{err:#}"),
                );
                return;
            }
        };
        let watermark = load_watermark(&self.inner.config.state_dir);
        let transport_cfg = self.transport_config(use_peers);
        let current_version = self.inner.config.current_version.clone();
        let cancel = AtomicBool::new(false);

        let rt = match tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(err) => {
                self.fail(
                    attempt,
                    None,
                    UpdateFailure::CheckFailed,
                    None,
                    err.to_string(),
                );
                return;
            }
        };

        let check_timeout = transport_cfg.manifest_timeout + Duration::from_secs(25);
        let result = rt.block_on(async {
            tokio::time::timeout(
                check_timeout,
                transport::check_for_update(
                    &reference,
                    &current_version,
                    UpdateTarget::current(),
                    watermark,
                    &transport_cfg,
                    &cancel,
                ),
            )
            .await
            .map_err(|_| anyhow!("update check timed out"))?
        });

        let checked_at = unix_secs();
        let mut start_auto_install = false;

        match result {
            Ok(resolved) => {
                if let Some(ev) = resolved.watermark.as_ref() {
                    save_watermark(&self.inner.config.state_dir, ev);
                }
                let check = resolved.check;
                let tag = display_manifest_tag(&check.manifest);
                let available = check.update_available;
                let has_asset = check.asset.is_some();
                let mut state = self.lock();
                if state.attempt != attempt {
                    return;
                }
                let manual = state.activity == Activity::ManualCheck;
                state.activity = Activity::Idle;
                state.last_checked_secs = Some(checked_at);
                if !available {
                    state.available_version = None;
                    state.verified_check = None;
                    state.diagnostic = None;
                    if !matches!(state.stage, Stage::Updated { .. }) || manual {
                        state.stage = Stage::UpToDate;
                        state.updated_notice_until = None;
                    }
                    state.revision = state.revision.wrapping_add(1);
                    save_status(&self.inner.config.state_dir, checked_at, None);
                } else if !has_asset {
                    state.available_version = None;
                    state.verified_check = None;
                    state.stage = Stage::Failed {
                        version: Some(tag),
                        failure: UpdateFailure::NoAppForComputer,
                        context: None,
                    };
                    state.revision = state.revision.wrapping_add(1);
                    save_status(&self.inner.config.state_dir, checked_at, None);
                } else {
                    if state.dismissed_version.as_deref() != Some(tag.as_str()) {
                        state.dismissed_version = None;
                    }
                    state.available_version = Some(tag.clone());
                    state.verified_check = Some((reference, check));
                    state.diagnostic = None;
                    state.stage = Stage::Available {
                        version: tag.clone(),
                    };
                    state.revision = state.revision.wrapping_add(1);
                    save_status(&self.inner.config.state_dir, checked_at, Some(tag.clone()));
                    if auto_install
                        && !playing_game
                        && state.dismissed_version.as_deref() != Some(tag.as_str())
                        && state.auto_install_attempted.as_deref() != Some(tag.as_str())
                    {
                        state.auto_install_attempted = Some(tag);
                        start_auto_install = true;
                    }
                }
            }
            Err(err) => {
                let mut state = self.lock();
                if state.attempt != attempt {
                    return;
                }
                let manual = state.activity == Activity::ManualCheck;
                state.activity = Activity::Idle;
                state.last_checked_secs = Some(checked_at);
                state.diagnostic = Some(format!("{err:#}"));
                // Silent background checks shouldn't pop up an error banner if offline.
                if manual {
                    let known = state.available_version.clone();
                    state.stage = Stage::Failed {
                        version: known,
                        failure: UpdateFailure::CheckFailed,
                        context: None,
                    };
                }
                state.revision = state.revision.wrapping_add(1);
            }
        }

        if start_auto_install {
            self.install(use_peers);
        }
    }

    fn run_install(self, version: String, attempt: u64, use_peers: bool) {
        let (reference, has_override) = match self.resolve_reference() {
            Ok(pair) => pair,
            Err(err) => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::InstallFailed,
                    None,
                    format!("{err:#}"),
                );
                return;
            }
        };

        let cached_check = {
            let state = self.lock();
            state
                .verified_check
                .as_ref()
                .filter(|(r, _)| r == &reference)
                .map(|(_, c)| c.clone())
        };

        let transport_cfg = self.transport_config(use_peers);
        let cancel = AtomicBool::new(false);
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(err) => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::InstallFailed,
                    None,
                    err.to_string(),
                );
                return;
            }
        };

        let check = match cached_check {
            Some(c) => c,
            None => {
                let watermark = load_watermark(&self.inner.config.state_dir);
                match rt.block_on(transport::check_for_update(
                    &reference,
                    &self.inner.config.current_version,
                    UpdateTarget::current(),
                    watermark,
                    &transport_cfg,
                    &cancel,
                )) {
                    Ok(resolved) => {
                        if let Some(ev) = resolved.watermark.as_ref() {
                            save_watermark(&self.inner.config.state_dir, ev);
                        }
                        resolved.check
                    }
                    Err(err) => {
                        self.fail(
                            attempt,
                            Some(version),
                            UpdateFailure::DownloadFailed,
                            None,
                            format!("{err:#}"),
                        );
                        return;
                    }
                }
            }
        };

        match install::select_install_route(has_override) {
            InstallRoute::Haps(info) => {
                self.set_stage(
                    attempt,
                    Stage::Installing {
                        version: version.clone(),
                    },
                );
                match install::apply_haps_update(
                    &info,
                    &check,
                    &self.inner.config.relaunch,
                    &cancel,
                ) {
                    Ok(_) => {
                        save_pending(
                            &self.inner.config.state_dir,
                            &PendingUpdate {
                                version: version.clone(),
                                from_version: self.inner.config.current_version.clone(),
                                started_at: unix_secs(),
                            },
                        );
                        self.set_stage(attempt, Stage::Restarting { version });
                    }
                    Err(err) => {
                        let diagnostic = format!("{err:#}");
                        if is_haps_audit_requirement_error(&diagnostic) {
                            self.fail(
                                attempt,
                                Some(version),
                                UpdateFailure::AuditRequired,
                                None,
                                diagnostic,
                            );
                        } else {
                            self.fail(
                                attempt,
                                Some(version),
                                UpdateFailure::InstallFailed,
                                summarize_install_error(&diagnostic),
                                diagnostic,
                            );
                        }
                    }
                }
                return;
            }
            InstallRoute::HapsManagedBlocked => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::InstallFailed,
                    None,
                    "Iris Games is managed by Haps; update it with `haps update`.".into(),
                );
                return;
            }
            InstallRoute::Direct => {}
        }

        let staging = match tempfile::Builder::new()
            .prefix("iris-games-update-")
            .tempdir()
        {
            Ok(dir) => dir,
            Err(err) => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::InstallFailed,
                    None,
                    err.to_string(),
                );
                return;
            }
        };

        let progress_updater = self.clone();
        let progress_version = version.clone();
        let total_hint = Arc::new(Mutex::new(None::<u64>));
        let last_emit = Arc::new(Mutex::new(Instant::now() - PROGRESS_THROTTLE));
        let callback: DownloadCallback = Arc::new(move |event| match event {
            DownloadEvent::Started { content_length } => {
                if let Ok(mut guard) = total_hint.lock() {
                    *guard = content_length;
                }
                progress_updater.set_stage(
                    attempt,
                    Stage::Downloading {
                        version: progress_version.clone(),
                        downloaded: 0,
                        total: content_length,
                    },
                );
            }
            DownloadEvent::Progress { downloaded, .. } => {
                let should_emit = last_emit
                    .lock()
                    .map(|mut t| {
                        let now = Instant::now();
                        if now.duration_since(*t) >= PROGRESS_THROTTLE {
                            *t = now;
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(true);
                if should_emit {
                    let total = total_hint.lock().ok().and_then(|g| *g);
                    progress_updater.set_stage(
                        attempt,
                        Stage::Downloading {
                            version: progress_version.clone(),
                            downloaded,
                            total,
                        },
                    );
                }
            }
            DownloadEvent::Finished { total } => {
                progress_updater.set_stage(
                    attempt,
                    Stage::Downloading {
                        version: progress_version.clone(),
                        downloaded: total,
                        total: Some(total),
                    },
                );
            }
        });

        let download_limit = transport_cfg.download_timeout + Duration::from_secs(30);
        let payload = match rt.block_on(async {
            tokio::time::timeout(
                download_limit,
                transport::download_verified_update(
                    &reference,
                    &check,
                    staging.path(),
                    &transport_cfg,
                    Some(callback),
                    &cancel,
                ),
            )
            .await
            .map_err(|_| anyhow!("update download timed out"))?
        }) {
            Ok(payload) => payload,
            Err(err) => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::DownloadFailed,
                    None,
                    format!("{err:#}"),
                );
                return;
            }
        };

        self.set_stage(
            attempt,
            Stage::Verifying {
                version: version.clone(),
            },
        );
        self.set_stage(
            attempt,
            Stage::Installing {
                version: version.clone(),
            },
        );

        match install::apply_direct_update(
            payload,
            self.inner.config.app_path.as_deref(),
            &self.inner.config.state_dir,
            &self.inner.config.relaunch,
        ) {
            Ok(()) => {
                save_pending(
                    &self.inner.config.state_dir,
                    &PendingUpdate {
                        version: version.clone(),
                        from_version: self.inner.config.current_version.clone(),
                        started_at: unix_secs(),
                    },
                );
                self.set_stage(attempt, Stage::Restarting { version });
            }
            Err(InstallError::NoPermission(folder)) => {
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::NoPermission,
                    Some(folder.clone()),
                    format!("no write permission in {folder}"),
                );
            }
            Err(InstallError::Failed(err)) => {
                let diagnostic = format!("{err:#}");
                self.fail(
                    attempt,
                    Some(version),
                    UpdateFailure::InstallFailed,
                    summarize_install_error(&diagnostic),
                    diagnostic,
                );
            }
        }
    }

    fn set_stage(&self, attempt: u64, stage: Stage) {
        let mut state = self.lock();
        if state.attempt != attempt {
            return;
        }
        state.stage = stage;
        state.revision = state.revision.wrapping_add(1);
    }

    fn fail(
        &self,
        attempt: u64,
        version: Option<String>,
        failure: UpdateFailure,
        context: Option<String>,
        diagnostic: String,
    ) {
        let mut state = self.lock();
        if state.attempt != attempt {
            return;
        }
        state.activity = Activity::Idle;
        state.diagnostic = Some(diagnostic);
        state.stage = Stage::Failed {
            version,
            failure,
            context,
        };
        state.revision = state.revision.wrapping_add(1);
    }
}

fn build_view(state: &State, config: &UpdaterConfig) -> UpdateView {
    let haps_managed = hashtree_updater::is_haps_managed_install();
    let mut view = UpdateView {
        step: UpdateStep::Idle,
        current_version: config.current_version.clone(),
        version: String::new(),
        status: String::new(),
        detail: None,
        progress: None,
        busy: false,
        show_banner: false,
        can_check: true,
        can_dismiss: false,
        action_label: None,
        secondary_action_label: None,
        quit_to_finish: false,
        last_checked_secs: state.last_checked_secs,
        diagnostic: state.diagnostic.clone(),
        haps_managed,
    };

    match &state.stage {
        Stage::Idle => {}
        Stage::Checking => {
            view.step = UpdateStep::Checking;
            view.status = "Checking for updates…".into();
            view.busy = true;
            view.can_check = false;
        }
        Stage::UpToDate => {
            view.step = UpdateStep::UpToDate;
            view.status = "Up to date".into();
        }
        Stage::Available { version } => {
            view.step = UpdateStep::Available;
            view.version = version.clone();
            view.status = format!("Update {version} available");
            view.action_label = Some("Install".into());
            view.can_dismiss = true;
            view.show_banner = state.dismissed_version.as_deref() != Some(version.as_str());
        }
        Stage::Fetching { version } => {
            view.step = UpdateStep::Fetching;
            view.version = version.clone();
            view.status = format!("Preparing update {version}…");
            view.busy = true;
            view.can_check = false;
            view.show_banner = true;
        }
        Stage::Downloading {
            version,
            downloaded,
            total,
        } => {
            view.step = UpdateStep::Downloading;
            view.version = version.clone();
            match total.filter(|t| *t > 0) {
                Some(total) => {
                    let done = (*downloaded).min(total);
                    let frac = (done as f64 / total as f64).clamp(0.0, 1.0);
                    view.progress = Some(frac);
                    view.status = format!("Downloading {version}… {:.0}%", frac * 100.0);
                    view.detail = Some(format!("{} of {}", megabytes(done), megabytes(total)));
                }
                None => {
                    view.status = format!("Downloading {version}… {}", megabytes(*downloaded));
                }
            }
            view.busy = true;
            view.can_check = false;
            view.show_banner = true;
        }
        Stage::Verifying { version } => {
            view.step = UpdateStep::Verifying;
            view.version = version.clone();
            view.status = "Verifying update…".into();
            view.progress = Some(1.0);
            view.busy = true;
            view.can_check = false;
            view.show_banner = true;
        }
        Stage::Installing { version } => {
            view.step = UpdateStep::Installing;
            view.version = version.clone();
            view.status = format!("Installing {version}…");
            view.busy = true;
            view.can_check = false;
            view.show_banner = true;
        }
        Stage::Restarting { version } => {
            view.step = UpdateStep::Restarting;
            view.version = version.clone();
            view.status = "Restarting Iris Games…".into();
            view.busy = true;
            view.can_check = false;
            view.show_banner = true;
            view.quit_to_finish = true;
        }
        Stage::Updated { version } => {
            view.step = UpdateStep::Updated;
            view.version = version.clone();
            view.status = format!("Updated to {version}");
            view.can_dismiss = true;
            view.show_banner = true;
        }
        Stage::Failed {
            version,
            failure,
            context,
        } => {
            view.step = UpdateStep::Failed;
            view.version = version.clone().unwrap_or_default();
            let (status, detail) = match failure {
                UpdateFailure::CheckFailed => (
                    "Couldn’t check for updates".into(),
                    Some("Check your connection and try again.".into()),
                ),
                UpdateFailure::NoAppForComputer => (
                    match version {
                        Some(v) => format!("Update {v} isn’t available for this computer"),
                        None => "No update available for this computer".into(),
                    },
                    None,
                ),
                UpdateFailure::DownloadFailed => (
                    "Couldn’t download the update".into(),
                    Some("Check your connection and try again.".into()),
                ),
                UpdateFailure::AuditRequired => (
                    match version {
                        Some(v) => format!("Update {v} needs a Haps audit"),
                        None => "Update needs a Haps audit".into(),
                    },
                    Some("Review this version in the App Store.".into()),
                ),
                UpdateFailure::InstallFailed => (
                    "Couldn’t install the update".into(),
                    Some(match context {
                        Some(reason) if !reason.is_empty() => reason.clone(),
                        _ => "Check the App Store or try again.".into(),
                    }),
                ),
                UpdateFailure::NoPermission => (
                    "Couldn’t replace Iris Games".into(),
                    Some(match context {
                        Some(folder) => format!("No permission to update apps in {folder}."),
                        None => "No permission to update the app folder.".into(),
                    }),
                ),
                UpdateFailure::DidNotFinish => (
                    "The update didn’t finish".into(),
                    Some(match context {
                        Some(cur) => format!("Iris Games is still on {cur}. Try again."),
                        None => "Try again.".into(),
                    }),
                ),
            };
            view.status = status;
            view.detail = detail;
            view.action_label = match failure {
                UpdateFailure::NoAppForComputer => None,
                _ if !failure.during_install() && version.is_some() => Some("Install".into()),
                _ => Some("Retry".into()),
            };
            view.secondary_action_label = Some("Open App Store".into());
            view.can_dismiss = true;
            let dismissed = version
                .as_deref()
                .is_some_and(|v| state.dismissed_version.as_deref() == Some(v));
            view.show_banner = !dismissed && (failure.during_install() || version.is_some());
        }
    }

    view
}

fn is_haps_audit_requirement_error(message: &str) -> bool {
    message.contains("release requires ") && message.contains(" audit(s) from your social graph")
}

// Diagnostics may contain untrusted warning text, command lines or local paths.
// Only show known reasons in the desktop banner and tooltip.
fn summarize_install_error(diagnostic: &str) -> Option<String> {
    let lower = diagnostic.to_ascii_lowercase();
    let reason = if lower.contains("trusted release warnings") {
        "A trusted reviewer warned against this version. Check the App Store for details."
    } else if lower.contains("publisher is muted") {
        "You muted this publisher."
    } else if lower.contains("release changed") {
        "The release changed. Check for updates again."
    } else if lower.contains("failed to restore the previous version") {
        "Couldn’t restore the previous version. Check your installation in the App Store."
    } else if lower.contains("no space left") || lower.contains("disk is full") {
        "Free up disk space and try again."
    } else if lower.contains("permission denied") || lower.contains("access is denied") {
        "Check that you have permission to update this app."
    } else if lower.contains("target missing") || lower.contains("no launchable app") {
        "The app is missing from this update. Check the App Store."
    } else {
        return None;
    };
    Some(reason.into())
}

fn version_reached(current: &str, target: &str) -> bool {
    let c = current.trim().trim_start_matches(['v', 'V']);
    let t = target.trim().trim_start_matches(['v', 'V']);
    if c == t {
        return true;
    }
    match (Version::parse(c), Version::parse(t)) {
        (Ok(cv), Ok(tv)) => cv >= tv,
        _ => false,
    }
}

fn megabytes(bytes: u64) -> String {
    let mb = bytes as f64 / 1_000_000.0;
    if mb < 10.0 {
        format!("{mb:.1} MB")
    } else {
        format!("{mb:.0} MB")
    }
}

fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn write_json_atomic<T: Serialize>(dir: &Path, name: &str, value: &T) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(mut file) = tempfile::NamedTempFile::new_in(dir)
        && serde_json::to_writer(&mut file, value).is_ok()
    {
        let _ = file.persist(dir.join(name));
    }
}

fn load_watermark(dir: &Path) -> Option<Event> {
    let bytes = fs::read(dir.join(WATERMARK_FILE)).ok()?;
    if bytes.len() > 64 * 1024 {
        return None;
    }
    let event: Event = serde_json::from_slice(&bytes).ok()?;
    event.verify().ok()?;
    Some(event)
}

fn save_watermark(dir: &Path, event: &Event) {
    write_json_atomic(dir, WATERMARK_FILE, event);
}

fn load_pending(dir: &Path) -> Option<PendingUpdate> {
    let bytes = fs::read(dir.join(PENDING_FILE)).ok()?;
    if bytes.len() > 4096 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn save_pending(dir: &Path, pending: &PendingUpdate) {
    write_json_atomic(dir, PENDING_FILE, pending);
}

fn clear_pending(dir: &Path) {
    let _ = fs::remove_file(dir.join(PENDING_FILE));
}

fn load_status(dir: &Path) -> Option<SavedStatus> {
    let bytes = fs::read(dir.join(STATUS_FILE)).ok()?;
    if bytes.len() > 4096 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn save_status(dir: &Path, checked_at: u64, available_version: Option<String>) {
    write_json_atomic(
        dir,
        STATUS_FILE,
        &SavedStatus {
            checked_at,
            available_version,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use hashtree_core::{
        HashTree, HashTreeConfig, MemoryStore, NHashData, Store, nhash_encode_full,
    };
    use nostr::{EventBuilder, Keys, Kind, Tag, Timestamp, nips::nip19::ToBech32};
    use serde_json::json;
    use std::sync::atomic::Ordering;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, tungstenite::protocol::Message};

    struct TestReleaseServers {
        relay_url: String,
        blossom_url: String,
        update_ref: String,
        relay_task: tokio::task::JoinHandle<()>,
        blossom_task: tokio::task::JoinHandle<()>,
    }

    impl Drop for TestReleaseServers {
        fn drop(&mut self) {
            self.relay_task.abort();
            self.blossom_task.abort();
        }
    }

    async fn start_test_haps_release(
        version: &str,
        files: Vec<(&str, bool, Vec<u8>)>,
    ) -> Result<TestReleaseServers> {
        let keys = Keys::generate();
        let npub = keys.public_key().to_bech32()?;
        let target = UpdateTarget::current().as_str().to_owned();
        let storage = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()).public());

        let mut file_entries = Vec::new();
        for (path, executable, bytes) in files {
            let (cid, size) = tree.put_file(&bytes).await?;
            file_entries.push(json!({
                "path": path,
                "cid": cid.to_string(),
                "size": size,
                "executable": executable,
            }));
        }
        let manifest_bytes = serde_json::to_vec(&json!({
            "schema": "haps.files.v1",
            "files": file_entries,
        }))?;
        let (manifest_cid, _) = tree.put_file(&manifest_bytes).await?;

        let pkg = if cfg!(target_os = "macos") {
            json!({
                "name": "iris-games",
                "version": version,
                "target": target,
                "description": "Iris Games test release",
                "commands": {},
                "app": "Iris Games.app",
            })
        } else {
            let bin = if cfg!(target_os = "windows") {
                "iris-games-desktop.exe"
            } else {
                "iris-games-desktop"
            };
            json!({
                "name": "iris-games",
                "version": version,
                "target": target,
                "description": "Iris Games test release",
                "commands": { "iris-games": bin },
                "app": serde_json::Value::Null,
            })
        };
        let release_content = serde_json::to_string(&json!({
            "schema": "haps.release.v1",
            "package": pkg,
            "manifest": manifest_cid.to_string(),
        }))?;
        let release_event = EventBuilder::new(Kind::from(30078), release_content)
            .tags([
                Tag::parse(["d", &format!("haps/release/iris-games/{version}/{target}")]).unwrap(),
                Tag::parse(["haps", "release"]).unwrap(),
            ])
            .custom_created_at(Timestamp::now())
            .sign_with_keys(&keys)?;
        let release_bytes = serde_json::to_vec(&release_event)?;
        let (release_cid, _) = tree.put_file(&release_bytes).await?;

        // Build minimal outer payload directory (unencrypted) so HapsPayloadStore reads native blocks directly.
        let root_cid = tree.put_directory(vec![]).await?;
        let payload = format!(
            "htree://{}",
            nhash_encode_full(&NHashData {
                hash: root_cid.hash,
                decrypt_key: root_cid.key,
            })?
        );
        let (card_cid, _) = tree.put_file(br#"{"name":"iris-games"}"#).await?;
        let head_content = serde_json::to_string(&json!({
            "schema": "haps.package-head.v1",
            "description": "Iris Games",
            "payload": payload,
            "card": card_cid.to_string(),
            "releases": [{
                "id": release_event.id.to_hex(),
                "cid": release_cid.to_string(),
                "version": version,
                "target": target,
            }],
        }))?;
        let head_event = EventBuilder::new(Kind::from(32267), head_content)
            .tags([
                Tag::parse(["d", "iris-games"]).unwrap(),
                Tag::parse(["haps_head", "1"]).unwrap(),
            ])
            .custom_created_at(Timestamp::now())
            .sign_with_keys(&keys)?;

        // Spawn loopback Nostr WebSocket relay serving head_event.
        let relay_listener = TcpListener::bind("127.0.0.1:0").await?;
        let relay_addr = relay_listener.local_addr()?;
        let relay_event = head_event.clone();
        let relay_task = tokio::spawn(async move {
            while let Ok((stream, _)) = relay_listener.accept().await {
                let ev = relay_event.clone();
                tokio::spawn(async move {
                    let Ok(mut ws) = accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let Ok(row) = serde_json::from_str::<serde_json::Value>(&text) else {
                            continue;
                        };
                        if row.get(0).and_then(|v| v.as_str()) == Some("REQ")
                            && let Some(sub) = row.get(1).and_then(|v| v.as_str())
                        {
                            let _ = ws
                                .send(Message::Text(json!(["EVENT", sub, ev]).to_string().into()))
                                .await;
                            let _ = ws
                                .send(Message::Text(json!(["EOSE", sub]).to_string().into()))
                                .await;
                        }
                    }
                });
            }
        });

        // Spawn loopback HTTP Blossom server serving every block in `storage`.
        let blossom_listener = TcpListener::bind("127.0.0.1:0").await?;
        let blossom_addr = blossom_listener.local_addr()?;
        let store_clone = storage.clone();
        let blossom_task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = blossom_listener.accept().await {
                let st = store_clone.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let hash_hex = path.trim_start_matches('/').trim_end_matches(".bin");
                    let hash = hex::decode(hash_hex)
                        .ok()
                        .and_then(|b| <[u8; 32]>::try_from(b).ok());
                    let body = match hash {
                        Some(h) => st.get(&h).await.ok().flatten(),
                        None => None,
                    };
                    match body {
                        Some(bytes) => {
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                bytes.len()
                            );
                            let _ = stream.write_all(header.as_bytes()).await;
                            let _ = stream.write_all(&bytes).await;
                        }
                        None => {
                            let _ = stream
                                .write_all(
                                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                )
                                .await;
                        }
                    }
                });
            }
        });

        Ok(TestReleaseServers {
            relay_url: format!("ws://127.0.0.1:{}", relay_addr.port()),
            blossom_url: format!("http://127.0.0.1:{}", blossom_addr.port()),
            update_ref: format!("haps://{npub}/iris-games"),
            relay_task,
            blossom_task,
        })
    }

    #[test]
    fn auto_check_disabled_never_starts_and_pending_restart_shows_updated_banner() {
        let dir = tempfile::tempdir().unwrap();
        let updater = AppUpdater::with_config(UpdaterConfig {
            current_version: "0.1.8".into(),
            root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("Updates"),
            app_path: None,
            update_ref_override: Some(HAPS_UPDATE_REF.into()),
            auto_check_interval: Duration::from_secs(60),
            manifest_timeout: Duration::from_millis(200),
            download_timeout: Duration::from_secs(5),
            notice_duration: Duration::from_secs(10),
            relaunch: Relaunch::default(),
            allow_auto_checks: true,
        });
        let (changed, view) = updater.poll(false, false, false, false);
        assert!(changed);
        assert_eq!(view.step, UpdateStep::Idle);
        assert!(!view.show_banner);

        let (changed_again, _) = updater.poll(false, false, false, false);
        assert!(!changed_again);

        // Simulate successful restart into 0.1.9.
        save_pending(
            &dir.path().join("Updates"),
            &PendingUpdate {
                version: "v0.1.9".into(),
                from_version: "0.1.8".into(),
                started_at: unix_secs(),
            },
        );
        let restarted = AppUpdater::with_config(UpdaterConfig {
            current_version: "0.1.9".into(),
            root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("Updates"),
            app_path: None,
            update_ref_override: None,
            auto_check_interval: Duration::from_secs(60),
            manifest_timeout: Duration::from_millis(200),
            download_timeout: Duration::from_secs(5),
            notice_duration: Duration::from_secs(10),
            relaunch: Relaunch::default(),
            allow_auto_checks: false,
        });
        let v = restarted.view();
        assert_eq!(v.step, UpdateStep::Updated);
        assert!(v.show_banner);
        assert_eq!(v.status, "Updated to v0.1.9");
        let dismissed = restarted.dismiss_banner();
        assert!(!dismissed.show_banner);
        assert_eq!(dismissed.step, UpdateStep::UpToDate);
    }

    #[test]
    fn signed_haps_update_discovery_banner_dismissal_and_deferred_autoinstall() -> Result<()> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;

        let files: Vec<(&str, bool, Vec<u8>)> = if cfg!(target_os = "macos") {
            vec![
                (
                    "Iris Games.app/Contents/Info.plist",
                    false,
                    b"<plist>new</plist>".to_vec(),
                ),
                (
                    "Iris Games.app/Contents/MacOS/IrisGames",
                    true,
                    b"#!/bin/sh\necho new\n".to_vec(),
                ),
            ]
        } else if cfg!(target_os = "windows") {
            vec![("iris-games-desktop.exe", true, b"MZnewbinary".to_vec())]
        } else {
            vec![("iris-games-desktop", true, b"\x7fELFnewbinary".to_vec())]
        };

        let servers = rt.block_on(start_test_haps_release("9.9.9", files))?;
        let dir = tempfile::tempdir()?;
        let fake_app = dir.path().join("Iris Games.app");
        if cfg!(target_os = "macos") {
            fs::create_dir_all(fake_app.join("Contents/MacOS"))?;
            fs::write(fake_app.join("Contents/Info.plist"), b"<plist>old</plist>")?;
            fs::write(fake_app.join("Contents/MacOS/IrisGames"), b"old")?;
        }

        // Configure loopback transport via transport helper directly, verifying the full
        // hashtree-updater Haps check + download + bundle swap path.
        let reference = UpdateRef::parse(&servers.update_ref)?;
        let cfg = TransportConfig {
            relays: vec![servers.relay_url.clone()],
            blossom_servers: vec![servers.blossom_url.clone()],
            blocks_dir: Some(dir.path().join("Blocks")),
            use_peers: false,
            manifest_timeout: Duration::from_millis(500),
            download_timeout: Duration::from_secs(10),
        };
        let cancel = AtomicBool::new(false);
        let resolved = rt.block_on(transport::check_for_update(
            &reference,
            "0.1.8",
            UpdateTarget::current(),
            None,
            &cfg,
            &cancel,
        ))?;
        assert!(resolved.check.update_available);
        assert_eq!(display_manifest_tag(&resolved.check.manifest), "v9.9.9");
        assert!(resolved.watermark.is_some());

        // Download verified unpacked files via hashtree-updater.
        let staging = tempfile::tempdir()?;
        let saw_progress = Arc::new(AtomicBool::new(false));
        let flag = saw_progress.clone();
        let payload = rt.block_on(transport::download_verified_update(
            &reference,
            &resolved.check,
            staging.path(),
            &cfg,
            Some(Arc::new(move |ev| {
                if matches!(ev, DownloadEvent::Finished { .. }) {
                    flag.store(true, Ordering::Release);
                }
            })),
            &cancel,
        ))?;
        assert!(saw_progress.load(Ordering::Acquire));

        #[cfg(target_os = "macos")]
        {
            let relaunch = Relaunch {
                wait_pid: 0,
                program: PathBuf::from("/usr/bin/true"),
            };
            install::apply_direct_update(
                payload,
                Some(&fake_app),
                &dir.path().join("Updates"),
                &relaunch,
            )
            .map_err(|e| anyhow!("{e:?}"))?;
            assert_eq!(
                fs::read(fake_app.join("Contents/Info.plist"))?,
                b"<plist>new</plist>"
            );
            assert_eq!(
                fs::read(fake_app.join("Contents/MacOS/IrisGames"))?,
                b"#!/bin/sh\necho new\n"
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = payload;
        }

        // Verify deferred auto-install respects `playing_game` and banner dismissal.
        let updater = AppUpdater::with_config(UpdaterConfig {
            current_version: "0.1.8".into(),
            root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("Updates"),
            app_path: Some(fake_app.clone()),
            update_ref_override: Some(servers.update_ref.clone()),
            auto_check_interval: Duration::from_secs(3600),
            manifest_timeout: Duration::from_millis(500),
            download_timeout: Duration::from_secs(10),
            notice_duration: Duration::from_secs(10),
            relaunch: Relaunch {
                wait_pid: 0,
                program: PathBuf::from("/usr/bin/true"),
            },
            allow_auto_checks: false,
        });
        {
            let mut st = updater.lock();
            st.available_version = Some("v9.9.9".into());
            st.verified_check = Some((reference.clone(), resolved.check.clone()));
            st.stage = Stage::Available {
                version: "v9.9.9".into(),
            };
            st.revision += 1;
        }
        let v = updater.view();
        assert_eq!(v.step, UpdateStep::Available);
        assert!(v.show_banner);
        assert_eq!(v.status, "Update v9.9.9 available");

        // While playing a game, auto-install must NOT interrupt gameplay.
        let (_, while_playing) = updater.poll(false, true, false, true);
        assert_eq!(while_playing.step, UpdateStep::Available);

        // Dismiss hides the banner without losing the known available version.
        let dismissed = updater.dismiss_banner();
        assert!(!dismissed.show_banner);
        assert_eq!(dismissed.step, UpdateStep::Available);

        Ok(())
    }

    #[test]
    fn haps_audit_and_install_failures_surface_actionable_details() {
        let dir = tempfile::tempdir().unwrap();
        let updater = AppUpdater::with_config(UpdaterConfig {
            current_version: "0.1.13".into(),
            root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("Updates"),
            app_path: None,
            update_ref_override: None,
            auto_check_interval: Duration::from_secs(60),
            manifest_timeout: Duration::from_millis(200),
            download_timeout: Duration::from_secs(5),
            notice_duration: Duration::from_secs(10),
            relaunch: Relaunch::default(),
            allow_auto_checks: false,
        });
        updater.fail(
            0,
            Some("v0.1.14".into()),
            UpdateFailure::AuditRequired,
            None,
            "haps update failed: release requires 1 audit(s) from your social graph; found 0."
                .into(),
        );
        let audit_view = updater.view();
        assert_eq!(audit_view.step, UpdateStep::Failed);
        assert_eq!(audit_view.status, "Update v0.1.14 needs a Haps audit");
        assert_eq!(
            audit_view.detail.as_deref(),
            Some("Review this version in the App Store.")
        );

        assert!(is_haps_audit_requirement_error(
            "release requires 2 audit(s) from your social graph; found 1"
        ));
        assert!(!is_haps_audit_requirement_error("publisher is muted"));
        assert_eq!(summarize_install_error("unexpected /private/path"), None);
        let summarized = summarize_install_error(
            "install failed: haps update failed: trusted release warnings:\n  abc: broken build",
        );
        assert_eq!(
            summarized.as_deref(),
            Some(
                "A trusted reviewer warned against this version. Check the App Store for details."
            )
        );
        updater.fail(
            0,
            Some("v0.1.14".into()),
            UpdateFailure::InstallFailed,
            summarized,
            "haps update failed: trusted release warnings: abc: broken build".into(),
        );
        let install_view = updater.view();
        assert_eq!(install_view.status, "Couldn’t install the update");
        assert_eq!(
            install_view.detail.as_deref(),
            Some(
                "A trusted reviewer warned against this version. Check the App Store for details."
            )
        );
    }
}
