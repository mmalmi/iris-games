//! Pure headless `wasm-v1` multiplayer host daemon (no GPU, window, audio, or voice).
//!
//! Resumes `<saves>/<package-id>.host.json` when present so the `#join=` invite link,
//! seed, room secret, and open listing stay stable across restarts and host migrations.
//! Accepts an optional `--config <FILE>` server config (standard Quake/Source `key value`
//! or `key = value` lines with `#` / `//` comments): host-level directives (`mode`,
//! `max_players`, `game_link`, `package`, `saves`, `package_id`) configure the daemon
//! while the full config file is also forwarded to the game's `load_save` hook on boot
//! (e.g. `bot_minplayers 5`, `bot_skill 1`, `spectate 1`, `map lqdm1`, `fraglimit 20`).
use anyhow::{Context, Result, bail, ensure};
use iris_games::{
    app::{INPUT_SKIP_RENDER, Player},
    frame::Frame,
    net::JoinOptions,
    package::Package,
};
use std::{
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TICK_INTERVAL: Duration = Duration::from_micros(16_667);
const SAVE_REFRESH_INTERVAL: Duration = Duration::from_secs(3600);
const STATUS_LOG_INTERVAL: Duration = Duration::from_secs(300);
const MAX_CONFIG_BYTES: usize = 64 * 1024;
const DEFAULT_RECORD_MAX_MB: u64 = 512;

const KEY_DOWN_LO: u32 = 1 << 17;
const KEY_RIGHT_LO: u32 = 1 << 19;
const KEY_M_HI: u32 = 1 << 4;

#[derive(Default)]
struct ParsedHostConfig {
    package: Option<PathBuf>,
    saves: Option<PathBuf>,
    package_id: Option<String>,
    mode: Option<String>,
    game_link: Option<String>,
    max_players: Option<u16>,
    record_dir: Option<PathBuf>,
    record_max_mb: Option<u64>,
    has_game_spectate: bool,
}

fn strip_cfg_comment(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'#' {
            return &raw[..i];
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') && (i == 0 || bytes[i - 1] != b':') {
            return &raw[..i];
        }
        i += 1;
    }
    raw
}

fn parse_host_config(text: &str) -> ParsedHostConfig {
    let mut out = ParsedHostConfig::default();
    for raw_line in text.lines() {
        let line = strip_cfg_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let Some(mut key) = parts.next().map(str::trim) else {
            continue;
        };
        let mut rest = parts.next().map(str::trim).unwrap_or("");
        if key.eq_ignore_ascii_case("set")
            || key.eq_ignore_ascii_case("seta")
            || key.eq_ignore_ascii_case("sets")
        {
            let mut sub = rest.splitn(2, |c: char| c.is_whitespace() || c == '=');
            let Some(k2) = sub.next().map(str::trim) else {
                continue;
            };
            key = k2;
            rest = sub.next().map(str::trim).unwrap_or("");
        }
        let val = rest
            .trim_start_matches('=')
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .trim();
        if key.is_empty() || val.is_empty() {
            continue;
        }
        match key.to_ascii_lowercase().as_str() {
            "package" => out.package = Some(PathBuf::from(val)),
            "saves" => out.saves = Some(PathBuf::from(val)),
            "package_id" => out.package_id = Some(val.to_owned()),
            "mode" => out.mode = Some(val.to_owned()),
            "game_link" => out.game_link = Some(val.to_owned()),
            "max_players" | "maxplayers" => {
                if let Ok(n) = val.parse::<u16>() {
                    out.max_players = Some(n.clamp(2, 64));
                }
            }
            "record_dir" => out.record_dir = Some(PathBuf::from(val)),
            "record_max_mb" => {
                if let Ok(n) = val.parse::<u64>() {
                    out.record_max_mb = Some(n.clamp(1, 65_536));
                }
            }
            "spectate" | "host_spectate" | "dedicated" => {
                out.has_game_spectate = true;
            }
            _ => {}
        }
    }
    out
}

struct Args {
    package: PathBuf,
    saves: PathBuf,
    package_id: Option<String>,
    mode: String,
    game_link: Option<String>,
    max_players: Option<u16>,
    record_dir: Option<PathBuf>,
    record_max_mb: u64,
    config_path: Option<PathBuf>,
    config_bytes: Option<Vec<u8>>,
    quake_spectate: bool,
    max_frames: Option<u64>,
}

fn parse_args() -> Result<Args> {
    let mut package: Option<PathBuf> = None;
    let mut saves: Option<PathBuf> = None;
    let mut package_id: Option<String> = None;
    let mut mode: Option<String> = None;
    let mut game_link: Option<String> = None;
    let mut max_players: Option<u16> = None;
    let mut record_dir: Option<PathBuf> = None;
    let mut record_max_mb: Option<u64> = None;
    let mut config_path: Option<PathBuf> = None;
    let mut quake_spectate = false;
    let mut max_frames: Option<u64> = None;

    let mut it = std::env::args_os().skip(1);
    while let Some(arg) = it.next() {
        let s = arg.to_string_lossy();
        match s.as_ref() {
            "--config" => {
                config_path = Some(PathBuf::from(
                    it.next().context("Missing value for --config")?,
                ));
            }
            "--package" => {
                package = Some(PathBuf::from(
                    it.next().context("Missing value for --package")?,
                ));
            }
            "--saves" => {
                saves = Some(PathBuf::from(
                    it.next().context("Missing value for --saves")?,
                ));
            }
            "--package-id" => {
                package_id = Some(
                    it.next()
                        .context("Missing value for --package-id")?
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--mode" => {
                mode = Some(
                    it.next()
                        .context("Missing value for --mode")?
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--game-link" => {
                game_link = Some(
                    it.next()
                        .context("Missing value for --game-link")?
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--max-players" => {
                let raw = it
                    .next()
                    .context("Missing value for --max-players")?
                    .to_string_lossy()
                    .into_owned();
                let n: u16 = raw.parse().context("Invalid --max-players value")?;
                max_players = Some(n.clamp(2, 64));
            }
            "--record-dir" => {
                record_dir = Some(PathBuf::from(
                    it.next().context("Missing value for --record-dir")?,
                ));
            }
            "--record-max-mb" => {
                let raw = it
                    .next()
                    .context("Missing value for --record-max-mb")?
                    .to_string_lossy()
                    .into_owned();
                let n: u64 = raw.parse().context("Invalid --record-max-mb value")?;
                record_max_mb = Some(n.clamp(1, 65_536));
            }
            "--quake-spectate" => {
                quake_spectate = true;
            }
            "--max-frames" => {
                let raw = it
                    .next()
                    .context("Missing value for --max-frames")?
                    .to_string_lossy()
                    .into_owned();
                max_frames = Some(raw.parse().context("Invalid --max-frames value")?);
            }
            "-h" | "--help" => {
                eprintln!(
                    "Usage: iris-games-host [--config <FILE>] --package <DIR> --saves <DIR> [--package-id <ID>] [--mode host|host-open] [--max-players <N>] [--game-link <URL>] [--record-dir <DIR>] [--record-max-mb <N>] [--quake-spectate] [--max-frames <N>]"
                );
                std::process::exit(0);
            }
            other => bail!("Unknown argument: {other}"),
        }
    }

    let mut config_bytes = None;
    let mut cfg_has_spectate = false;
    if let Some(ref path) = config_path {
        let raw = std::fs::read_to_string(path)
            .with_context(|| format!("Could not read server config at {}", path.display()))?;
        ensure!(
            raw.len() <= MAX_CONFIG_BYTES,
            "Server config exceeds {} bytes",
            MAX_CONFIG_BYTES
        );
        let parsed = parse_host_config(&raw);
        if package.is_none() {
            package = parsed.package;
        }
        if saves.is_none() {
            saves = parsed.saves;
        }
        if package_id.is_none() {
            package_id = parsed.package_id;
        }
        if mode.is_none() {
            mode = parsed.mode;
        }
        if game_link.is_none() {
            game_link = parsed.game_link;
        }
        if max_players.is_none() {
            max_players = parsed.max_players;
        }
        if record_dir.is_none() {
            record_dir = parsed.record_dir;
        }
        if record_max_mb.is_none() {
            record_max_mb = parsed.record_max_mb;
        }
        cfg_has_spectate = parsed.has_game_spectate;
        config_bytes = Some(raw.into_bytes());
    }

    let mode = mode.unwrap_or_else(|| "host".to_owned());
    ensure!(
        mode == "host" || mode == "host-open",
        "--mode must be 'host' or 'host-open'"
    );
    Ok(Args {
        package: package.context("Missing required --package <DIR>")?,
        saves: saves.context("Missing required --saves <DIR>")?,
        package_id,
        mode,
        game_link,
        max_players,
        record_dir,
        record_max_mb: record_max_mb.unwrap_or(DEFAULT_RECORD_MAX_MB),
        config_path,
        config_bytes,
        // Avoid double-toggling spectate when server config already specifies it.
        quake_spectate: quake_spectate && !cfg_has_spectate,
        max_frames,
    })
}

fn existing_dir_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

fn spawn_record_writer(
    dir: PathBuf,
    cap_bytes: u64,
) -> Result<(mpsc::SyncSender<Vec<u8>>, std::thread::JoinHandle<()>)> {
    std::fs::create_dir_all(&dir)
        .with_context(|| format!("Could not create record dir {}", dir.display()))?;
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(16);
    let handle = std::thread::Builder::new()
        .name("record-writer".into())
        .spawn(move || {
            let mut total_bytes = existing_dir_bytes(&dir);
            let mut chunks: u64 = 0;
            let mut cap_warned = false;
            while let Ok(blob) = rx.recv() {
                let len = blob.len() as u64;
                if total_bytes.saturating_add(len) > cap_bytes {
                    if !cap_warned {
                        cap_warned = true;
                        eprintln!(
                            "iris-games-host: recording cap reached ({} / {} bytes) in {}; skipping further writes",
                            total_bytes,
                            cap_bytes,
                            dir.display()
                        );
                    }
                    continue;
                }
                let now_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let ext = if blob.starts_with(b"QTRJ") {
                    "qtrj"
                } else {
                    "bin"
                };
                chunks += 1;
                let tmp = dir.join(format!(".tmp-{now_ms}-{chunks:05}.{ext}"));
                let final_path = dir.join(format!("{now_ms}-{chunks:05}.{ext}"));
                if let Err(err) = std::fs::write(&tmp, &blob)
                    .and_then(|()| std::fs::rename(&tmp, &final_path))
                {
                    let _ = std::fs::remove_file(&tmp);
                    eprintln!("iris-games-host: recording write failed: {err}");
                    continue;
                }
                total_bytes = total_bytes.saturating_add(len);
                if chunks == 1 || chunks % 10 == 0 {
                    eprintln!(
                        "iris-games-host: recorded chunk #{chunks} ({len} B, total {:.1} MiB / {:.0} MiB) -> {}",
                        total_bytes as f64 / (1024.0 * 1024.0),
                        cap_bytes as f64 / (1024.0 * 1024.0),
                        final_path.display()
                    );
                }
            }
        })
        .context("Could not spawn record-writer thread")?;
    Ok((tx, handle))
}

fn write_u32(buf: &mut [u8; 128], offset: usize, value: u32) {
    buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn write_f64(buf: &mut [u8; 128], offset: usize, value: f64) {
    buf[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let library = args
        .saves
        .parent()
        .unwrap_or(&args.saves)
        .join("Library");
    let mut pkg = Package::open_for_library(&args.package, &library)
        .with_context(|| format!("Could not open package at {}", args.package.display()))?;
    if let Some(id) = args.package_id {
        ensure!(!id.trim().is_empty(), "--package-id cannot be empty");
        pkg.id = id;
    }
    let title = pkg.manifest.title.clone();
    let pkg_id = pkg.id.clone();

    let join = JoinOptions {
        keys: None,
        game_link: args.game_link,
        // Headless host does not listen/speak and never forwards voice audio.
        voice_enabled: false,
        host_config: args.config_bytes,
    };
    let mut player = Player::new_with(pkg, &args.saves, &args.mode, join)?;
    if let Some(limit) = args.max_players {
        let _ = player.set_max_players(limit);
    }
    let record_writer = if let Some(ref dir) = args.record_dir {
        let cap_bytes = args.record_max_mb.saturating_mul(1024 * 1024);
        let (tx, handle) = spawn_record_writer(dir.clone(), cap_bytes)?;
        player.enable_storage_write_sink(tx);
        eprintln!(
            "iris-games-host: async recording sink enabled dir={} cap_mb={}",
            dir.display(),
            args.record_max_mb
        );
        Some(handle)
    } else {
        None
    };
    let mut frame = Frame::default();

    // Optional legacy Quake Dedicated Server (Spectating) toggle sequence when no server config sets `spectate`:
    // M (open map menu) -> Right (Settings tab) -> Down x4 (Host Mode row) -> Right (Spectating) -> M (close).
    let spectate_keys: &[(u32, u32)] = &[
        (0, KEY_M_HI),
        (KEY_RIGHT_LO, 0),
        (KEY_DOWN_LO, 0),
        (KEY_DOWN_LO, 0),
        (KEY_DOWN_LO, 0),
        (KEY_DOWN_LO, 0),
        (KEY_RIGHT_LO, 0),
        (0, KEY_M_HI),
    ];
    let mut spectate_step: usize = 0;
    let mut connected_frames: u64 = 0;

    let mut elapsed_ms: f64 = 0.0;
    let mut last_tick = Instant::now();
    let mut last_save_refresh = Instant::now();
    let mut last_status_log = Instant::now();
    let mut announced_ready = false;
    let mut last_peers: Option<u32> = None;
    let mut last_listed: Option<bool> = None;
    let mut total_frames: u64 = 0;

    eprintln!(
        "iris-games-host: starting title={title:?} package_id={pkg_id} mode={} config={:?} quake_spectate={}",
        args.mode, args.config_path, args.quake_spectate
    );

    loop {
        let tick_start = Instant::now();
        let dt_ms = (tick_start.duration_since(last_tick).as_secs_f32() * 1000.0).clamp(1.0, 100.0);
        last_tick = tick_start;
        elapsed_ms += f64::from(dt_ms);

        let mut input = [0u8; 128];
        write_u32(&mut input, 0, 640);
        write_u32(&mut input, 4, 360);
        write_u32(&mut input, 8, 1.0f32.to_bits());
        write_u32(&mut input, 12, INPUT_SKIP_RENDER);
        write_f64(&mut input, 80, elapsed_ms);

        if args.quake_spectate
            && connected_frames >= 3
            && !player.is_stepping()
            && spectate_step < spectate_keys.len()
        {
            let (lo, hi) = spectate_keys[spectate_step];
            write_u32(&mut input, 24, lo);
            write_u32(&mut input, 28, hi);
            spectate_step += 1;
            if spectate_step == spectate_keys.len() {
                eprintln!("iris-games-host: enabled Quake server spectate mode");
            }
        }

        player.step_into(&input, dt_ms, &mut frame)?;
        total_frames += 1;

        if let Some(status) = player.status() {
            if status.connected {
                connected_frames += 1;
                if !announced_ready {
                    announced_ready = true;
                    let invite_prefix = status
                        .invite
                        .get(..18)
                        .unwrap_or(status.invite.as_str());
                    eprintln!(
                        "iris-games-host: ready access={} max_players={} seed={} invite_prefix={invite_prefix}...",
                        status.access, status.max_players, status.seed
                    );
                }
            }
            if last_peers != Some(status.peer_count)
                || last_listed != Some(status.listed)
                || last_status_log.elapsed() >= STATUS_LOG_INTERVAL
            {
                last_peers = Some(status.peer_count);
                last_listed = Some(status.listed);
                last_status_log = Instant::now();
                eprintln!(
                    "iris-games-host: connected={} listed={} peers={}/{} detail={:?} rtt_ms={:?} direct={:?}",
                    status.connected,
                    status.listed,
                    status.peer_count,
                    status.max_players,
                    status.detail,
                    status.rtt_ms,
                    status.direct
                );
            }
        }

        if last_save_refresh.elapsed() >= SAVE_REFRESH_INTERVAL {
            let _ = player.save();
            last_save_refresh = Instant::now();
        }

        if let Some(limit) = args.max_frames
            && total_frames >= limit
        {
            let _ = player.save();
            break;
        }

        let sleep_for = TICK_INTERVAL.saturating_sub(tick_start.elapsed());
        if !sleep_for.is_zero() {
            std::thread::sleep(sleep_for);
        }
    }

    drop(player);
    if let Some(handle) = record_writer {
        let _ = handle.join();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quake_style_server_config_for_host_daemon() {
        let cfg = r#"
            # Headless server config
            mode = host-open
            max_players 16
            set game_link "https://games.iris.to/npub1585q/quake/play"
            // Game cvars ignored by host parser except spectate detection
            spectate 1
            bot_minplayers 5
            bot_skill 1
            record_dir /var/lib/iris-games-host/recordings
            record_max_mb 256
        "#;
        let parsed = parse_host_config(cfg);
        assert_eq!(parsed.mode.as_deref(), Some("host-open"));
        assert_eq!(parsed.max_players, Some(16));
        assert_eq!(
            parsed.game_link.as_deref(),
            Some("https://games.iris.to/npub1585q/quake/play")
        );
        assert_eq!(
            parsed.record_dir,
            Some(PathBuf::from("/var/lib/iris-games-host/recordings"))
        );
        assert_eq!(parsed.record_max_mb, Some(256));
        assert!(parsed.has_game_spectate);
    }

    #[test]
    fn record_writer_persists_qtrj_chunks_and_enforces_disk_cap() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (tx, handle) = spawn_record_writer(dir.path().to_path_buf(), 20)?;
        tx.send(b"QTRJ12345678".to_vec()).unwrap(); // 12 B -> ok
        tx.send(b"QTRJabcdefgh".to_vec()).unwrap(); // +12 B = 24 B > 20 B cap -> skipped
        drop(tx);
        handle.join().unwrap();

        let files: Vec<PathBuf> = std::fs::read_dir(dir.path())?
            .flatten()
            .map(|e| e.path())
            .collect();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].extension().and_then(|s| s.to_str()), Some("qtrj"));
        assert_eq!(std::fs::read(&files[0])?, b"QTRJ12345678");
        Ok(())
    }
}
