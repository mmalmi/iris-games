//! Cross-platform login startup registration (macOS LaunchAgent, Linux XDG
//! autostart desktop entry, Windows HKCU Run registry value).
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

pub const MINIMIZED_LAUNCH_ARG: &str = "--minimized";
pub const HIDDEN_LAUNCH_ARG: &str = "--hidden";
pub const BACKGROUND_LAUNCH_ARG: &str = "--background";

#[cfg(any(target_os = "macos", test))]
const MACOS_LAUNCH_AGENT_LABEL: &str = "to.iris.games.login";
#[cfg(any(all(unix, not(target_os = "macos")), test))]
const LINUX_AUTOSTART_FILE: &str = "iris-games.desktop";
#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const WINDOWS_APP_NAME: &str = "Iris Games";

pub fn is_minimized_arg(arg: &str) -> bool {
    arg == MINIMIZED_LAUNCH_ARG || arg == HIDDEN_LAUNCH_ARG || arg == BACKGROUND_LAUNCH_ARG
}

fn sync_disabled() -> bool {
    std::env::var_os("IRIS_GAMES_TEST_HOME").is_some()
        || std::env::var("IRIS_GAMES_DISABLE_LOGIN_SYNC")
            .ok()
            .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE"))
}

/// Apply the user's launch-at-login preference to the current OS session.
/// Never touches host login items in test/isolated environments.
pub fn sync(enabled: bool, start_minimized: bool) -> Result<()> {
    if sync_disabled() {
        return Ok(());
    }
    let exe = current_launch_executable()?;
    sync_for_executable(&exe, enabled, start_minimized)
}

fn current_launch_executable() -> Result<PathBuf> {
    let exe = std::env::current_exe().context("Could not locate the Iris Games executable")?;
    Ok(exe)
}

#[cfg(target_os = "macos")]
fn sync_for_executable(exe: &Path, enabled: bool, start_minimized: bool) -> Result<()> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .context("Could not locate your home folder")?;
    let agents_dir = home.join("Library").join("LaunchAgents");
    sync_macos_plist_in(&agents_dir, exe, enabled, start_minimized)
}

#[cfg(any(target_os = "macos", test))]
fn sync_macos_plist_in(
    agents_dir: &Path,
    exe: &Path,
    enabled: bool,
    start_minimized: bool,
) -> Result<()> {
    let plist_path = agents_dir.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
    if !enabled {
        if plist_path.exists() {
            std::fs::remove_file(&plist_path)
                .with_context(|| format!("Could not remove {}", plist_path.display()))?;
        }
        return Ok(());
    }
    let exe_str = exe
        .to_str()
        .context("Iris Games path contains unsupported characters")?;
    let body = macos_launch_agent_plist(exe_str, start_minimized);
    std::fs::create_dir_all(agents_dir)
        .with_context(|| format!("Could not create {}", agents_dir.display()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(agents_dir)?;
    std::io::Write::write_all(&mut tmp, body.as_bytes())?;
    tmp.persist(&plist_path)
        .map_err(|err| err.error)
        .with_context(|| format!("Could not write {}", plist_path.display()))?;
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn macos_launch_agent_plist(executable: &str, start_minimized: bool) -> String {
    let minimized_entry = if start_minimized {
        format!(
            "\n    <string>{}</string>",
            xml_escape(MINIMIZED_LAUNCH_ARG)
        )
    } else {
        String::new()
    };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
           <key>Label</key>\n\
           <string>{label}</string>\n\
           <key>ProgramArguments</key>\n\
           <array>\n\
             <string>{exe}</string>{minimized_entry}\n\
           </array>\n\
           <key>RunAtLoad</key>\n\
           <true/>\n\
           <key>LimitLoadToSessionType</key>\n\
           <string>Aqua</string>\n\
         </dict>\n\
         </plist>\n",
        label = xml_escape(MACOS_LAUNCH_AGENT_LABEL),
        exe = xml_escape(executable),
    )
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(all(unix, not(target_os = "macos")))]
fn sync_for_executable(exe: &Path, enabled: bool, start_minimized: bool) -> Result<()> {
    let dir = linux_autostart_dir().context("Could not locate XDG autostart directory")?;
    sync_linux_desktop_in(&dir, exe, enabled, start_minimized)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_autostart_dir() -> Option<PathBuf> {
    if let Some(config_home) = std::env::var_os("XDG_CONFIG_HOME").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(config_home).join("autostart"));
    }
    std::env::var_os("HOME")
        .filter(|p| !p.is_empty())
        .map(|home| PathBuf::from(home).join(".config").join("autostart"))
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn sync_linux_desktop_in(
    autostart_dir: &Path,
    exe: &Path,
    enabled: bool,
    start_minimized: bool,
) -> Result<()> {
    let path = autostart_dir.join(LINUX_AUTOSTART_FILE);
    if !enabled {
        if path.exists() {
            std::fs::remove_file(&path)
                .with_context(|| format!("Could not remove {}", path.display()))?;
        }
        return Ok(());
    }
    let exe_str = exe
        .to_str()
        .context("Iris Games path contains unsupported characters")?;
    let body = linux_desktop_entry(exe_str, start_minimized);
    std::fs::create_dir_all(autostart_dir)
        .with_context(|| format!("Could not create {}", autostart_dir.display()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(autostart_dir)?;
    std::io::Write::write_all(&mut tmp, body.as_bytes())?;
    tmp.persist(&path)
        .map_err(|err| err.error)
        .with_context(|| format!("Could not write {}", path.display()))?;
    Ok(())
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn linux_desktop_entry(executable: &str, start_minimized: bool) -> String {
    let exec = if start_minimized {
        format!("{} {MINIMIZED_LAUNCH_ARG}", desktop_exec_arg(executable))
    } else {
        desktop_exec_arg(executable)
    };
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=Iris Games\n\
         Exec={exec}\n\
         Icon=iris-games\n\
         Terminal=false\n\
         Categories=Game;\n\
         X-GNOME-Autostart-enabled=true\n\
         NoDisplay=true\n"
    )
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn desktop_exec_arg(value: &str) -> String {
    if !value
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '"' | '\\' | '`' | '$'))
    {
        return value.to_owned();
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('`', "\\`")
        .replace('$', "\\$");
    format!("\"{escaped}\"")
}

#[cfg(target_os = "windows")]
fn sync_for_executable(exe: &Path, enabled: bool, start_minimized: bool) -> Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if enabled {
        let exe_str = exe
            .to_str()
            .context("Iris Games path contains unsupported characters")?;
        let command = windows_run_command(exe_str, start_minimized);
        let output = Command::new("reg.exe")
            .args([
                "add",
                WINDOWS_RUN_KEY,
                "/v",
                WINDOWS_APP_NAME,
                "/t",
                "REG_SZ",
                "/d",
                &command,
                "/f",
            ])
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .context("Could not update Windows startup registration")?;
        if !output.status.success() {
            anyhow::bail!("Could not enable launch on startup ({})", output.status);
        }
    } else {
        let output = Command::new("reg.exe")
            .args(["delete", WINDOWS_RUN_KEY, "/v", WINDOWS_APP_NAME, "/f"])
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .context("Could not update Windows startup registration")?;
        // Exit code 1 can mean the value did not exist; treat missing key as already disabled.
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if !stderr.to_ascii_lowercase().contains("unable to find") {
                anyhow::bail!("Could not disable launch on startup ({})", output.status);
            }
        }
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn windows_run_command(executable: &str, start_minimized: bool) -> String {
    if start_minimized {
        format!("\"{executable}\" {MINIMIZED_LAUNCH_ARG}")
    } else {
        format!("\"{executable}\"")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_plist_writes_minimized_arg_and_removes_cleanly() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = Path::new("/Applications/Iris Games.app/Contents/MacOS/IrisGames");
        sync_macos_plist_in(dir.path(), exe, true, true)?;
        let plist = dir.path().join("to.iris.games.login.plist");
        let text = std::fs::read_to_string(&plist)?;
        assert!(
            text.contains("<string>/Applications/Iris Games.app/Contents/MacOS/IrisGames</string>")
        );
        assert!(text.contains("<string>--minimized</string>"));
        assert!(text.contains("<key>RunAtLoad</key>"));

        sync_macos_plist_in(dir.path(), exe, true, false)?;
        let text = std::fs::read_to_string(&plist)?;
        assert!(!text.contains("--minimized"));

        sync_macos_plist_in(dir.path(), exe, false, true)?;
        assert!(!plist.exists());
        Ok(())
    }

    #[test]
    fn linux_desktop_entry_quotes_spaces_and_handles_minimized() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = Path::new("/opt/Iris Games/iris-games-desktop");
        sync_linux_desktop_in(dir.path(), exe, true, true)?;
        let file = dir.path().join("iris-games.desktop");
        let text = std::fs::read_to_string(&file)?;
        assert!(text.contains("Exec=\"/opt/Iris Games/iris-games-desktop\" --minimized\n"));

        sync_linux_desktop_in(dir.path(), exe, true, false)?;
        let text = std::fs::read_to_string(&file)?;
        assert!(text.contains("Exec=\"/opt/Iris Games/iris-games-desktop\"\n"));
        assert!(!text.contains("--minimized"));

        sync_linux_desktop_in(dir.path(), exe, false, true)?;
        assert!(!file.exists());
        Ok(())
    }

    #[test]
    fn windows_command_formats_quoted_path_and_minimized_flag() {
        assert_eq!(
            windows_run_command(r"C:\Program Files\Iris Games\iris-games-desktop.exe", true),
            "\"C:\\Program Files\\Iris Games\\iris-games-desktop.exe\" --minimized"
        );
        assert_eq!(
            windows_run_command(r"C:\Program Files\Iris Games\iris-games-desktop.exe", false),
            "\"C:\\Program Files\\Iris Games\\iris-games-desktop.exe\""
        );
    }
}
