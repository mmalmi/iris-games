//! Pure headless `wasm-v1` multiplayer host daemon (no GPU, window, audio, or voice).
//!
//! Resumes `<saves>/<package-id>.host.json` when present so the `#join=` invite link,
//! seed, room secret, and open listing stay stable across restarts and host migrations.
use anyhow::{Context, Result, bail, ensure};
use iris_games::{
    app::{INPUT_SKIP_RENDER, Player},
    frame::Frame,
    net::JoinOptions,
    package::Package,
};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

const TICK_INTERVAL: Duration = Duration::from_micros(16_667);
const SAVE_REFRESH_INTERVAL: Duration = Duration::from_secs(3600);
const STATUS_LOG_INTERVAL: Duration = Duration::from_secs(300);

const KEY_DOWN_LO: u32 = 1 << 17;
const KEY_RIGHT_LO: u32 = 1 << 19;
const KEY_M_HI: u32 = 1 << 4;

struct Args {
    package: PathBuf,
    saves: PathBuf,
    package_id: Option<String>,
    mode: String,
    game_link: Option<String>,
    quake_spectate: bool,
    max_frames: Option<u64>,
}

fn parse_args() -> Result<Args> {
    let mut package: Option<PathBuf> = None;
    let mut saves: Option<PathBuf> = None;
    let mut package_id: Option<String> = None;
    let mut mode = "host".to_owned();
    let mut game_link: Option<String> = None;
    let mut quake_spectate = false;
    let mut max_frames: Option<u64> = None;

    let mut it = std::env::args_os().skip(1);
    while let Some(arg) = it.next() {
        let s = arg.to_string_lossy();
        match s.as_ref() {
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
                mode = it
                    .next()
                    .context("Missing value for --mode")?
                    .to_string_lossy()
                    .into_owned();
            }
            "--game-link" => {
                game_link = Some(
                    it.next()
                        .context("Missing value for --game-link")?
                        .to_string_lossy()
                        .into_owned(),
                );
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
                    "Usage: iris-games-host --package <DIR> --saves <DIR> [--package-id <ID>] [--mode host|host-open] [--game-link <URL>] [--quake-spectate] [--max-frames <N>]"
                );
                std::process::exit(0);
            }
            other => bail!("Unknown argument: {other}"),
        }
    }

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
        quake_spectate,
        max_frames,
    })
}

fn write_u32(buf: &mut [u8; 128], offset: usize, value: u32) {
    buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn write_f64(buf: &mut [u8; 128], offset: usize, value: f64) {
    buf[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let mut pkg = Package::open(&args.package)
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
    };
    let mut player = Player::new_with(pkg, &args.saves, &args.mode, join)?;
    let mut frame = Frame::default();

    // Optional Quake Dedicated Server (Spectating) toggle sequence once runtime boots:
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
        "iris-games-host: starting title={title:?} package_id={pkg_id} mode={} quake_spectate={}",
        args.mode, args.quake_spectate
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

    Ok(())
}
