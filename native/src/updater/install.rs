//! Platform install, Haps delegation, and post-exit relaunch helpers.
use anyhow::{Context, Result, anyhow, bail};
use hashtree_updater::{
    HapsInstallInfo, HapsManagedUpdateResult, UpdateCheck, apply_haps_managed_update_for_install,
    current_haps_install, find_haps_binary, haps_release_event_id, is_haps_managed_install,
};
use serde::Deserialize;
#[cfg(target_os = "macos")]
use std::process::Output;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    thread,
    time::Duration,
};

use super::transport::DownloadedPayload;

static SWAP_NONCE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum InstallRoute {
    Haps(HapsInstallInfo),
    HapsManagedBlocked,
    Direct,
}

pub(crate) fn select_install_route(has_override_ref: bool) -> InstallRoute {
    if has_override_ref {
        return InstallRoute::Direct;
    }
    if let Some(info) = current_haps_install() {
        return InstallRoute::Haps(info);
    }
    if is_haps_managed_install() {
        return InstallRoute::HapsManagedBlocked;
    }
    InstallRoute::Direct
}

#[derive(Debug)]
pub(crate) enum InstallError {
    NoPermission(String),
    Failed(anyhow::Error),
}

impl From<anyhow::Error> for InstallError {
    fn from(error: anyhow::Error) -> Self {
        Self::Failed(error)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Relaunch {
    #[cfg_attr(not(unix), allow(dead_code))]
    pub wait_pid: u32,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub program: PathBuf,
}

impl Default for Relaunch {
    fn default() -> Self {
        Self {
            wait_pid: std::process::id(),
            program: PathBuf::from("/usr/bin/open"),
        }
    }
}

fn skip_open() -> bool {
    std::env::var("IRIS_GAMES_UPDATE_SKIP_OPEN")
        .ok()
        .is_some_and(|value| {
            let trimmed = value.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        })
}

pub(crate) fn open_url(url: &str) -> Result<()> {
    if skip_open() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/open")
            .arg(url)
            .stdin(Stdio::null())
            .status()
            .context("couldn't open Iris App Store")?;
        if !status.success() {
            bail!("couldn't open Iris App Store (exit {status})");
        }
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer.exe")
            .arg(url)
            .stdin(Stdio::null())
            .spawn()
            .map(drop)
            .context("couldn't open Iris App Store")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let status = Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .status()
            .context("couldn't open Iris App Store")?;
        if !status.success() {
            bail!("couldn't open Iris App Store (exit {status})");
        }
        Ok(())
    }
}

pub(crate) fn apply_haps_update(
    info: &HapsInstallInfo,
    check: &UpdateCheck,
    relaunch: &Relaunch,
    cancel: &AtomicBool,
) -> Result<HapsManagedUpdateResult> {
    if cancel.load(Ordering::Acquire) {
        bail!("update cancelled");
    }
    let release_id = haps_release_event_id(check);
    let (applied, used_unaudited) = apply_haps_managed_update_with_fallback(info, release_id)?;
    let launch_target = applied
        .app_path
        .clone()
        .or_else(|| {
            applied
                .command_path(Some("iris-games"))
                .map(Path::to_path_buf)
        })
        .ok_or_else(|| {
            let _ = rollback_haps(info, used_unaudited);
            anyhow!("Haps update succeeded but reported no launchable app path")
        })?;
    if !launch_target.exists() {
        let _ = rollback_haps(info, used_unaudited);
        bail!("Haps update target missing at {}", launch_target.display());
    }
    if let Err(err) = relaunch_target(relaunch, &launch_target) {
        if applied.updated && applied.release_id != info.current_release_id {
            let _ = rollback_haps(info, used_unaudited);
        }
        return Err(err);
    }
    Ok(applied)
}

pub(crate) fn is_haps_audit_requirement_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if lower.contains("warning") || lower.contains("muted") || lower.contains("publisher") {
        return false;
    }
    lower.contains("--allow-unaudited")
        || (lower.contains("audit")
            && (lower.contains("require")
                || lower.contains("found 0")
                || lower.contains("attestation")))
}

fn is_64_lower_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 4096 || path.starts_with('/') {
        return false;
    }
    path.split('/').all(|segment| {
        !segment.is_empty()
            && segment != "."
            && segment != ".."
            && !segment.ends_with(['.', ' '])
            && !segment
                .chars()
                .any(|c| c.is_control() || "\\:<>\"|?*".contains(c))
    })
}

fn default_minimum_attestations() -> usize {
    1
}

#[derive(Deserialize)]
struct HapsCliErrorEnvelope {
    error: Option<HapsCliErrorDetail>,
}

#[derive(Deserialize)]
struct HapsCliErrorDetail {
    message: Option<String>,
}

#[derive(Deserialize)]
struct HapsCliCheckEnvelope {
    #[serde(default)]
    status: String,
    current: HapsCliCheckRelease,
    release: HapsCliCheckRelease,
    #[serde(default = "default_minimum_attestations")]
    minimum_attestations: usize,
}

#[derive(Deserialize)]
struct HapsCliCheckRelease {
    #[serde(default)]
    release_id: String,
    #[serde(default)]
    audits: Vec<serde_json::Value>,
    #[serde(default)]
    warnings: Vec<serde_json::Value>,
    #[serde(default)]
    muted: bool,
    #[serde(default)]
    overmuted: bool,
}

#[derive(Deserialize)]
struct HapsCliInstallEnvelope {
    #[serde(default)]
    status: String,
    release: HapsCliReleaseJson,
    #[serde(default)]
    install_dir: Option<PathBuf>,
    #[serde(default)]
    app_path: Option<PathBuf>,
    #[serde(default)]
    command_paths: BTreeMap<String, PathBuf>,
}

#[derive(Deserialize)]
struct HapsCliReleaseJson {
    release_id: String,
    package: HapsCliPackageJson,
}

#[derive(Deserialize)]
struct HapsCliPackageJson {
    name: String,
    version: String,
    #[serde(default)]
    app: Option<String>,
    #[serde(default)]
    commands: BTreeMap<String, String>,
}

fn parse_haps_json_error(stdout: &str) -> Option<String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    let envelope: HapsCliErrorEnvelope = serde_json::from_str(trimmed).ok()?;
    envelope
        .error
        .and_then(|err| err.message)
        .map(|msg| msg.trim().to_string())
        .filter(|msg| !msg.is_empty())
}

fn current_haps_release_is_unaudited(
    haps_bin: &Path,
    info: &HapsInstallInfo,
    release_id: Option<&str>,
) -> bool {
    let mut cmd = Command::new(haps_bin);
    cmd.arg("--home")
        .arg(&info.home)
        .arg("update")
        .arg(info.package_identity())
        .arg("--check")
        .arg("--if-current")
        .arg(&info.current_release_id)
        .arg("--json");
    if let Some(release_id) = release_id.map(str::trim).filter(|id| is_64_lower_hex(id)) {
        cmd.arg("--release").arg(release_id);
    }
    let Ok(output) = cmd.stdin(Stdio::null()).output() else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let Ok(parsed) = serde_json::from_str::<HapsCliCheckEnvelope>(stdout.trim()) else {
        return false;
    };
    (parsed.status == "available" || parsed.status == "current")
        && parsed.minimum_attestations <= 1
        && (parsed.current.release_id.is_empty()
            || parsed.current.release_id == info.current_release_id)
        && parsed.current.audits.is_empty()
        && parsed.release.warnings.is_empty()
        && !parsed.release.muted
        && !parsed.release.overmuted
}

fn run_haps_update_unaudited(
    haps_bin: &Path,
    info: &HapsInstallInfo,
    release_id: Option<&str>,
) -> Result<HapsManagedUpdateResult> {
    let mut cmd = Command::new(haps_bin);
    cmd.arg("--home")
        .arg(&info.home)
        .arg("update")
        .arg(info.package_identity())
        .arg("--if-current")
        .arg(&info.current_release_id)
        .arg("--json");
    if let Some(release_id) = release_id.map(str::trim).filter(|id| is_64_lower_hex(id)) {
        cmd.arg("--release").arg(release_id);
    }
    cmd.arg("--allow-unaudited");
    let output = cmd.stdin(Stdio::null()).output().with_context(|| {
        format!(
            "failed to launch {} for Haps-managed update",
            haps_bin.display()
        )
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        let message = parse_haps_json_error(&stdout)
            .or_else(|| {
                let err = stderr.trim();
                (!err.is_empty()).then(|| err.to_string())
            })
            .or_else(|| {
                let out = stdout.trim();
                (!out.is_empty()).then(|| out.to_string())
            })
            .unwrap_or_else(|| format!("exit status {}", output.status));
        bail!("haps update failed: {message}");
    }
    let parsed: HapsCliInstallEnvelope = serde_json::from_str(stdout.trim())
        .context("failed to parse `haps update --json` output")?;
    if !parsed.status.is_empty() && parsed.status != "installed" && parsed.status != "current" {
        bail!("unexpected `haps update --json` status: {}", parsed.status);
    }
    let package = parsed.release.package.name;
    let version = parsed.release.package.version;
    let release_id = parsed.release.release_id;
    let tag = if version.starts_with('v') || version.starts_with('V') {
        version.clone()
    } else {
        format!("v{version}")
    };
    let install_dir = parsed.install_dir.unwrap_or_else(|| {
        info.home
            .join("packages")
            .join(&info.publisher_hex)
            .join(&package)
            .join(&release_id)
    });
    let app_path = parsed.app_path.or_else(|| {
        parsed
            .release
            .package
            .app
            .as_deref()
            .filter(|rel| is_safe_relative_path(rel))
            .map(|rel| install_dir.join(rel))
    });
    let mut command_paths = parsed.command_paths;
    if command_paths.is_empty() {
        for (cmd_name, rel) in &parsed.release.package.commands {
            if is_safe_relative_path(rel) {
                command_paths.insert(cmd_name.clone(), install_dir.join(rel));
            }
        }
    }
    let updated = release_id != info.current_release_id;
    Ok(HapsManagedUpdateResult {
        package,
        version,
        tag,
        release_id,
        updated,
        install_dir,
        app_path,
        command_paths,
    })
}

pub(crate) fn apply_haps_managed_update_with_fallback(
    info: &HapsInstallInfo,
    release_id: Option<&str>,
) -> Result<(HapsManagedUpdateResult, bool)> {
    match apply_haps_managed_update_for_install(info, release_id) {
        Ok(applied) => Ok((applied, false)),
        Err(err) => {
            let message = err.to_string();
            let haps_bin = find_haps_binary(&info.home);
            if is_haps_audit_requirement_error(&message)
                && current_haps_release_is_unaudited(&haps_bin, info, release_id)
            {
                let applied = run_haps_update_unaudited(&haps_bin, info, release_id)?;
                return Ok((applied, true));
            }
            Err(anyhow!("{err}"))
        }
    }
}

fn rollback_haps(info: &HapsInstallInfo, allow_unaudited: bool) -> Result<()> {
    let haps_bin = find_haps_binary(&info.home);
    let mut cmd = Command::new(&haps_bin);
    cmd.arg("--home")
        .arg(&info.home)
        .arg("--non-interactive")
        .arg("rollback")
        .arg(info.package_identity());
    if allow_unaudited {
        cmd.arg("--allow-unaudited");
    }
    let output = cmd
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("failed to run {} for Haps rollback", haps_bin.display()))?;
    if !output.status.success() {
        bail!("haps rollback exited with {}", output.status);
    }
    Ok(())
}

pub(crate) fn apply_direct_update(
    payload: DownloadedPayload,
    app_path: Option<&Path>,
    state_dir: &Path,
    relaunch: &Relaunch,
) -> Result<(), InstallError> {
    #[cfg(target_os = "macos")]
    {
        let _ = state_dir;
        apply_macos_direct(payload, app_path, relaunch)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = (app_path, state_dir);
        apply_linux_direct(payload, relaunch)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app_path;
        apply_windows_direct(payload, state_dir, relaunch)
    }
}

#[cfg(target_os = "macos")]
fn apply_macos_direct(
    payload: DownloadedPayload,
    app_path: Option<&Path>,
    relaunch: &Relaunch,
) -> Result<(), InstallError> {
    let target_app = app_path
        .map(Path::to_path_buf)
        .or_else(detect_current_app_bundle)
        .ok_or_else(|| InstallError::Failed(anyhow!("the app bundle location is unknown")))?;

    match payload {
        DownloadedPayload::UnpackedDir(dir) => {
            let new_app = find_app_bundle(&dir)
                .ok_or_else(|| InstallError::Failed(anyhow!("update has no Iris Games.app")))?;
            verify_macos_bundle(&target_app, &new_app)?;
            replace_macos_bundle(&new_app, &target_app, relaunch)
        }
        DownloadedPayload::File(archive) => {
            let unpack_dir = tempfile::Builder::new()
                .prefix("iris-games-unpack-")
                .tempdir()
                .map_err(|e| InstallError::Failed(e.into()))?;
            let output = Command::new("/usr/bin/tar")
                .arg("-xzf")
                .arg(&archive)
                .arg("-C")
                .arg(unpack_dir.path())
                .stdin(Stdio::null())
                .output()
                .context("failed to unpack update archive")?;
            if !output.status.success() {
                return Err(InstallError::Failed(anyhow!(
                    "failed to unpack update archive: {}",
                    stderr_snippet(&output)
                )));
            }
            let new_app = find_app_bundle(unpack_dir.path()).ok_or_else(|| {
                InstallError::Failed(anyhow!("update archive has no .app bundle"))
            })?;
            verify_macos_bundle(&target_app, &new_app)?;
            replace_macos_bundle(&new_app, &target_app, relaunch)
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn detect_current_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.extension().and_then(|s| s.to_str()) == Some("app") {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn find_app_bundle(root: &Path) -> Option<PathBuf> {
    let direct = root.join("Iris Games.app");
    if direct.is_dir() {
        return Some(direct);
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                if path.extension().and_then(|s| s.to_str()) == Some("app") {
                    return Some(path);
                }
                stack.push(path);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn verify_macos_bundle(running_app: &Path, new_app: &Path) -> Result<(), InstallError> {
    if !new_app.join("Contents/Info.plist").is_file()
        || !new_app.join("Contents/MacOS/IrisGames").is_file()
    {
        return Err(InstallError::Failed(anyhow!(
            "downloaded Iris Games.app is incomplete"
        )));
    }
    if let Some((team, identifier)) = macos_team_identity(running_app) {
        let req = format!(
            "=anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{team}\""
        );
        let output = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", "-R"])
            .arg(&req)
            .arg(new_app)
            .stdin(Stdio::null())
            .output()
            .context("failed to run codesign")?;
        if !output.status.success() {
            return Err(InstallError::Failed(anyhow!(
                "update signature check failed: {}",
                stderr_snippet(&output)
            )));
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_team_identity(bundle: &Path) -> Option<(String, String)> {
    let output = Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2"])
        .arg(bundle)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let team = stderr
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .map(str::trim)
        .filter(|t| {
            !t.is_empty() && *t != "not set" && t.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .map(str::to_owned)?;
    let identifier = stderr
        .lines()
        .find_map(|line| line.strip_prefix("Identifier="))
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        })
        .map(str::to_owned)?;
    Some((team, identifier))
}

#[cfg(target_os = "macos")]
fn replace_macos_bundle(
    new_app: &Path,
    dest_app: &Path,
    relaunch: &Relaunch,
) -> Result<(), InstallError> {
    let parent = dest_app.parent().ok_or_else(|| {
        InstallError::Failed(anyhow!("{} has no parent folder", dest_app.display()))
    })?;
    let name = dest_app
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| {
            InstallError::Failed(anyhow!("{} has no bundle name", dest_app.display()))
        })?;
    let pid = std::process::id();
    let nonce = SWAP_NONCE.fetch_add(1, Ordering::Relaxed);
    let staged = parent.join(format!(".{name}.update-{pid}-{nonce}"));
    let previous = parent.join(format!(".{name}.previous-{pid}-{nonce}"));
    let folder = folder_name(parent);
    let _ = fs::remove_dir_all(&staged);
    let _ = fs::remove_dir_all(&previous);
    // Probe write permission in the app's parent directory before copying.
    fs::create_dir(&staged).map_err(|err| match err.kind() {
        std::io::ErrorKind::PermissionDenied => InstallError::NoPermission(folder.clone()),
        _ => InstallError::Failed(anyhow!(err).context("prepare app folder")),
    })?;
    let _ = fs::remove_dir(&staged);

    let copy_out = Command::new("/usr/bin/ditto")
        .arg(new_app)
        .arg(&staged)
        .stdin(Stdio::null())
        .output()
        .context("copy updated app bundle")?;
    if !copy_out.status.success() {
        let _ = fs::remove_dir_all(&staged);
        return Err(InstallError::Failed(anyhow!(
            "couldn't copy updated app: {}",
            stderr_snippet(&copy_out)
        )));
    }
    if dest_app.exists()
        && let Err(err) = fs::rename(dest_app, &previous)
    {
        let _ = fs::remove_dir_all(&staged);
        return Err(match err.kind() {
            std::io::ErrorKind::PermissionDenied => InstallError::NoPermission(folder),
            _ => InstallError::Failed(anyhow!(err).context("move current app aside")),
        });
    }
    let restore = |cause: anyhow::Error| {
        let _ = fs::remove_dir_all(dest_app);
        if previous.exists() {
            let _ = fs::rename(&previous, dest_app);
        }
        let _ = fs::remove_dir_all(&staged);
        InstallError::Failed(cause)
    };
    if let Err(err) = fs::rename(&staged, dest_app) {
        return Err(restore(anyhow!(err).context("put updated app in place")));
    }
    spawn_macos_relaunch_and_cleanup(relaunch, dest_app, &previous).map_err(restore)?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn apply_linux_direct(payload: DownloadedPayload, relaunch: &Relaunch) -> Result<(), InstallError> {
    let current_exe =
        std::env::current_exe().context("could not determine current executable path")?;
    let exe_bytes = match payload {
        DownloadedPayload::UnpackedDir(dir) => {
            let bin = dir.join("iris-games-desktop");
            let bytes = fs::read(&bin)
                .with_context(|| format!("missing iris-games-desktop in {}", dir.display()))?;
            verify_elf(&bytes)?;
            bytes
        }
        DownloadedPayload::File(path) => {
            let bytes = fs::read(&path)
                .with_context(|| format!("missing downloaded update at {}", path.display()))?;
            if bytes.starts_with(b"\x7fELF") {
                bytes
            } else {
                let target = hashtree_updater::InstallTarget::new(&current_exe).executable(true);
                hashtree_updater::install_binary_archive(
                    &target.destination,
                    &bytes,
                    "iris-games-desktop",
                )
                .map_err(|err| classify_io_install_err(err, &current_exe))?;
                relaunch_target(relaunch, &current_exe)?;
                return Ok(());
            }
        }
    };
    hashtree_updater::install_binary(&current_exe, &exe_bytes, true)
        .map_err(|err| classify_io_install_err(err, &current_exe))?;
    relaunch_target(relaunch, &current_exe)?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn verify_elf(bytes: &[u8]) -> Result<(), InstallError> {
    if bytes.len() < 4 || &bytes[..4] != b"\x7fELF" {
        return Err(InstallError::Failed(anyhow!(
            "downloaded update is not a valid Linux executable"
        )));
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn classify_io_install_err(err: hashtree_updater::UpdateError, exe: &Path) -> InstallError {
    if let hashtree_updater::UpdateError::Io(ref io_err) = err
        && io_err.kind() == std::io::ErrorKind::PermissionDenied
    {
        return InstallError::NoPermission(folder_name(exe.parent().unwrap_or(exe)));
    }
    InstallError::Failed(anyhow!("{err}"))
}

#[cfg(target_os = "windows")]
fn apply_windows_direct(
    payload: DownloadedPayload,
    state_dir: &Path,
    relaunch: &Relaunch,
) -> Result<(), InstallError> {
    let _ = relaunch;
    let current_exe =
        std::env::current_exe().context("could not determine current executable path")?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| InstallError::Failed(anyhow!("executable has no parent folder")))?;
    // Verify write permission in the install folder before quitting.
    let probe = exe_dir.join(format!(
        ".iris-games-write-probe-{}-{}",
        std::process::id(),
        SWAP_NONCE.fetch_add(1, Ordering::Relaxed)
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
        }
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(InstallError::NoPermission(folder_name(exe_dir)));
        }
        Err(err) => {
            return Err(InstallError::Failed(
                anyhow!(err).context("check install folder permissions"),
            ));
        }
    }
    let staged_dir = state_dir.join(format!(
        "staged-{}-{}",
        std::process::id(),
        SWAP_NONCE.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&staged_dir).context("create Windows staging folder")?;
    match payload {
        DownloadedPayload::UnpackedDir(dir) => {
            let new_exe = dir.join("iris-games-desktop.exe");
            let bytes = fs::read(&new_exe).context("missing iris-games-desktop.exe in update")?;
            if bytes.len() < 2 || &bytes[..2] != b"MZ" {
                return Err(InstallError::Failed(anyhow!(
                    "downloaded update is not a valid Windows executable"
                )));
            }
            for entry in fs::read_dir(&dir).context("read unpacked update")? {
                let entry = entry.context("read unpacked entry")?;
                if entry.file_type().is_ok_and(|t| t.is_file()) {
                    fs::copy(entry.path(), staged_dir.join(entry.file_name()))
                        .context("stage update file")?;
                }
            }
        }
        DownloadedPayload::File(path) => {
            return Err(InstallError::Failed(anyhow!(
                "unsupported Windows archive format at {}",
                path.display()
            )));
        }
    }
    spawn_windows_swap_relaunch(&staged_dir, exe_dir, &current_exe)?;
    Ok(())
}

#[cfg(target_os = "macos")]
const MACOS_RELAUNCH_SWAP_SCRIPT: &str = r#"pid="$1"; app="$2"; previous="$3"; program="$4"
tries=0
while [ "$pid" -gt 0 ] && kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 1200 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
if [ "$pid" -gt 0 ] && kill -0 "$pid" 2>/dev/null; then
  exit 1
fi
if [ -n "$previous" ] && [ -e "$previous" ]; then
  rm -rf -- "$previous"
fi
exec "$program" "$app""#;

#[cfg(target_os = "macos")]
fn spawn_macos_relaunch_and_cleanup(
    relaunch: &Relaunch,
    app: &Path,
    previous: &Path,
) -> Result<()> {
    use std::os::unix::process::CommandExt;
    if skip_open() {
        let _ = fs::remove_dir_all(previous);
        return Ok(());
    }
    Command::new("/bin/sh")
        .arg("-c")
        .arg(MACOS_RELAUNCH_SWAP_SCRIPT)
        .arg("iris-games-relaunch")
        .arg(relaunch.wait_pid.to_string())
        .arg(app)
        .arg(previous)
        .arg(&relaunch.program)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map(drop)
        .context("start relaunch helper")
}

#[cfg(unix)]
pub(crate) fn relaunch_target(relaunch: &Relaunch, target: &Path) -> Result<()> {
    use std::os::unix::process::CommandExt;
    if skip_open() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_RELAUNCH_SWAP_SCRIPT)
            .arg("iris-games-relaunch")
            .arg(relaunch.wait_pid.to_string())
            .arg(target)
            .arg("")
            .arg(&relaunch.program)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map(drop)
            .context("start relaunch helper")
    }
    #[cfg(not(target_os = "macos"))]
    {
        const SCRIPT: &str = r#"pid="$1"; bin="$2"
tries=0
while [ "$pid" -gt 0 ] && kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 1200 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
if [ "$pid" -gt 0 ] && kill -0 "$pid" 2>/dev/null; then
  exit 1
fi
exec "$bin""#;
        Command::new("/bin/sh")
            .arg("-c")
            .arg(SCRIPT)
            .arg("iris-games-relaunch")
            .arg(relaunch.wait_pid.to_string())
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map(drop)
            .context("start relaunch helper")
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn relaunch_target(_relaunch: &Relaunch, target: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    if skip_open() {
        return Ok(());
    }
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const SCRIPT: &str = r"param([int]$AppPid, [string]$App)
$deadline = (Get-Date).AddSeconds(60)
while (Get-Process -Id $AppPid -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) { exit 1 }
  Start-Sleep -Milliseconds 200
}
Start-Process -FilePath $App
";
    let nonce = SWAP_NONCE.fetch_add(1, Ordering::Relaxed);
    let script = std::env::temp_dir().join(format!(
        "iris-games-relaunch-{}-{nonce}.ps1",
        std::process::id()
    ));
    fs::write(&script, SCRIPT).context("write relaunch helper")?;
    Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(&script)
        .arg("-AppPid")
        .arg(std::process::id().to_string())
        .arg("-App")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map(drop)
        .context("start relaunch helper")
}

#[cfg(target_os = "windows")]
fn spawn_windows_swap_relaunch(staged_dir: &Path, exe_dir: &Path, exe_path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    if skip_open() {
        return Ok(());
    }
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const SCRIPT: &str = r"param([int]$AppPid, [string]$Staged, [string]$Dest, [string]$Exe)
$deadline = (Get-Date).AddSeconds(60)
while (Get-Process -Id $AppPid -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) { exit 1 }
  Start-Sleep -Milliseconds 200
}
Get-ChildItem -LiteralPath $Staged -File | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Dest $_.Name) -Force
}
Remove-Item -LiteralPath $Staged -Recurse -Force -ErrorAction SilentlyContinue
Start-Process -FilePath $Exe
";
    let nonce = SWAP_NONCE.fetch_add(1, Ordering::Relaxed);
    let script = std::env::temp_dir().join(format!(
        "iris-games-swap-{}-{nonce}.ps1",
        std::process::id()
    ));
    fs::write(&script, SCRIPT).context("write Windows update helper")?;
    Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(&script)
        .arg("-AppPid")
        .arg(std::process::id().to_string())
        .arg("-Staged")
        .arg(staged_dir)
        .arg("-Dest")
        .arg(exe_dir)
        .arg("-Exe")
        .arg(exe_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map(drop)
        .context("start Windows update helper")
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| path.display().to_string())
}

#[cfg(target_os = "macos")]
fn stderr_snippet(output: &Output) -> String {
    let text = String::from_utf8_lossy(&output.stderr);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("exit status {}", output.status)
    } else {
        trimmed.chars().take(200).collect()
    }
}

/// Keep a brief sleep helper used by timeouts when stopping subprocesses.
#[allow(dead_code)]
pub(crate) fn brief_pause() {
    thread::sleep(Duration::from_millis(25));
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn haps_update_fallback_allows_unaudited_only_when_current_is_unaudited() {
        let pubkey = "a".repeat(64);
        let old_release = "b".repeat(64);
        let new_release = "c".repeat(64);
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join(".haps");
        let bin_dir = home.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let haps_bin = bin_dir.join("haps");
        let new_slot = home
            .join("packages")
            .join(&pubkey)
            .join("iris-games")
            .join(&new_release);
        let new_cmd = new_slot.join("iris-games-desktop");
        let info = HapsInstallInfo {
            home: home.clone(),
            publisher_hex: pubkey.clone(),
            package: "iris-games".to_string(),
            current_release_id: old_release.clone(),
        };

        // 1. Current unaudited + default minimum (1) + no warnings -> retries with --allow-unaudited.
        let ok_script = format!(
            r#"#!/bin/sh
has_check=0
has_allow=0
for arg in "$@"; do
  [ "$arg" = "--check" ] && has_check=1
  [ "$arg" = "--allow-unaudited" ] && has_allow=1
done
if [ "$has_check" = 1 ]; then
  cat <<'EOF'
{{"status":"available","minimum_attestations":1,"current":{{"release_id":"{old_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}},"release":{{"release_id":"{new_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}}}}
EOF
  exit 0
fi
if [ "$has_allow" = 1 ]; then
  cat <<'EOF'
{{"status":"installed","release":{{"release_id":"{new_release}","package":{{"name":"iris-games","version":"0.1.14","commands":{{"iris-games":"iris-games-desktop"}}}}}},"install_dir":"{}","command_paths":{{"iris-games":"{}"}}}}
EOF
  exit 0
fi
echo '{{"error":{{"code":"operation_failed","message":"release requires 1 audit(s) from your social graph; found 0. bypass with --allow-unaudited"}}}}'
exit 1
"#,
            new_slot.display(),
            new_cmd.display(),
        );
        fs::write(&haps_bin, ok_script).unwrap();
        fs::set_permissions(&haps_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let (applied, used_unaudited) =
            apply_haps_managed_update_with_fallback(&info, Some(&new_release)).unwrap();
        assert!(used_unaudited);
        assert_eq!(applied.release_id, new_release);
        assert_eq!(applied.version, "0.1.14");

        // 2. Current audited, hardened threshold (>1), or active warning must stay blocked.
        for check_json in [
            format!(
                r#"{{"status":"available","minimum_attestations":1,"current":{{"release_id":"{old_release}","audits":[{{"id":"a1"}}],"warnings":[],"muted":false,"overmuted":false}},"release":{{"release_id":"{new_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}}}}"#
            ),
            format!(
                r#"{{"status":"available","minimum_attestations":2,"current":{{"release_id":"{old_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}},"release":{{"release_id":"{new_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}}}}"#
            ),
            format!(
                r#"{{"status":"available","minimum_attestations":1,"current":{{"release_id":"{old_release}","audits":[],"warnings":[],"muted":false,"overmuted":false}},"release":{{"release_id":"{new_release}","audits":[],"warnings":[{{"id":"w1"}}],"muted":false,"overmuted":false}}}}"#
            ),
        ] {
            let blocked_script = format!(
                "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"--check\" ]; then\n    printf '%s\\n' '{check_json}'\n    exit 0\n  fi\n  if [ \"$arg\" = \"--allow-unaudited\" ]; then\n    echo 'unexpected --allow-unaudited' >&2\n    exit 99\n  fi\ndone\necho '{{\"error\":{{\"code\":\"operation_failed\",\"message\":\"release requires 1 audit(s) from your social graph; found 0. bypass with --allow-unaudited\"}}}}'\nexit 1\n"
            );
            fs::write(&haps_bin, blocked_script).unwrap();
            let err = apply_haps_managed_update_with_fallback(&info, Some(&new_release))
                .expect_err("must not bypass audits");
            assert!(is_haps_audit_requirement_error(&err.to_string()), "{err}");
        }
    }
}
