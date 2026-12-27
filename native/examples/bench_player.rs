//! Repeatable CPU/ABI runtime benchmark for comparing WASM engines and host overhead.
//! Run with: `cargo run --release --locked -p iris-games --example bench_player -- [--dump-wasm DIR] [--game DIR]`
use anyhow::Result;
use iris_games::{frame::Frame, package::Package, runtime::Runtime};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

fn build_compute_wasm() -> Vec<u8> {
    // 128 KiB linear memory; each step executes 200_000 SIMD128 + scalar iterations
    // over a 16 KiB working buffer (representative of voxel/physics/software-render CPU work).
    wat::parse_str(
        r#"(module
        (memory (export "memory") 2 16)
        (func (export "init") (param i32 i32) (result i32)
            (local $i i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            ;; seed working buffer at 4096..20480
            (loop $fill
                (i32.store (i32.add (i32.const 4096) (local.get $i)) (i32.xor (local.get $i) (local.get 0)))
                (local.set $i (i32.add (local.get $i) (i32.const 4)))
                (br_if $fill (i32.lt_u (local.get $i) (i32.const 16384))))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            (local $outer i32)
            (local $i i32)
            (local $acc v128)
            (local $mul v128)
            (local $add v128)
            (local.set $acc (v128.const f32x4 1.0 2.0 3.0 4.0))
            (local.set $mul (v128.const f32x4 1.0001 0.9999 1.0002 0.9998))
            (local.set $add (f32x4.splat (local.get 0)))
            (local.set $outer (i32.const 128))
            (loop $pass
                (local.set $i (i32.const 0))
                (loop $inner
                    (local.set $acc
                        (f32x4.add
                            (f32x4.mul (local.get $acc) (local.get $mul))
                            (v128.load (i32.add (i32.const 4096) (local.get $i)))))
                    (local.set $acc (f32x4.sub (local.get $acc) (local.get $add)))
                    (v128.store (i32.add (i32.const 4096) (local.get $i)) (local.get $acc))
                    (local.set $i (i32.add (local.get $i) (i32.const 16)))
                    (br_if $inner (i32.lt_u (local.get $i) (i32.const 16384))))
                (local.set $outer (i32.sub (local.get $outer) (i32.const 1)))
                (br_if $pass (local.get $outer)))
            (f32.store (i32.const 256) (f32x4.extract_lane 0 (local.get $acc)))
            i32.const 1)
    )"#,
    )
    .unwrap()
}

fn build_scalar_wasm() -> Vec<u8> {
    // Pure scalar integer + float ray/physics loop (~1.5M scalar ops per step).
    wat::parse_str(
        r#"(module
        (memory (export "memory") 2 16)
        (func (export "init") (param i32 i32) (result i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            (local $i i32)
            (local $h i32)
            (local $x f32)
            (local $y f32)
            (local.set $h (i32.const 0x12345678))
            (local.set $x (local.get 0))
            (local.set $y (f32.const 1.5))
            (local.set $i (i32.const 500000))
            (loop $l
                (local.set $h (i32.xor (i32.mul (local.get $h) (i32.const 1664525)) (i32.const 1013904223)))
                (local.set $x (f32.add (f32.mul (local.get $x) (f32.const 0.99999)) (f32.mul (local.get $y) (f32.const 0.0001))))
                (local.set $y (f32.sub (local.get $y) (f32.mul (local.get $x) (f32.const 0.0001))))
                (local.set $i (i32.sub (local.get $i) (i32.const 1)))
                (br_if $l (local.get $i)))
            (i32.store (i32.const 256) (local.get $h))
            (f32.store (i32.const 260) (local.get $x))
            i32.const 1)
    )"#,
    )
    .unwrap()
}

fn build_dynamic_mesh_wasm() -> Vec<u8> {
    // Uploads a 4,096-vertex mesh (147 KiB vertices + 24 KiB indices) and emits 200 draw calls each frame.
    wat::parse_str(
        r#"(module
        (memory (export "memory") 8 16)
        (func (export "init") (param i32 i32) (result i32)
            (local $i i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            ;; mesh_ops at 1024, draws at 2048, verts at 65536 (4096 * 36 = 147456 B), indices at 262144 (6144 * 4 = 24576 B)
            (i32.store (i32.const 16) (i32.const 1024))
            (i32.store (i32.const 32) (i32.const 2048))
            ;; init indices 0..4095 repeating
            (loop $idx
                (i32.store (i32.add (i32.const 262144) (i32.shl (local.get $i) (i32.const 2)))
                    (i32.and (local.get $i) (i32.const 4095)))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $idx (i32.lt_u (local.get $i) (i32.const 6144))))
            ;; init 200 draws
            (local.set $i (i32.const 0))
            (loop $drw
                (i32.store (i32.add (i32.const 2048) (i32.mul (local.get $i) (i32.const 80))) (i32.const 1))
                (i32.store (i32.add (i32.const 2056) (i32.mul (local.get $i) (i32.const 80))) (i32.const -1))
                (f32.store (i32.add (i32.const 2064) (i32.mul (local.get $i) (i32.const 80))) (f32.const 1.0))
                (f32.store (i32.add (i32.const 2084) (i32.mul (local.get $i) (i32.const 80))) (f32.const 1.0))
                (f32.store (i32.add (i32.const 2104) (i32.mul (local.get $i) (i32.const 80))) (f32.const 1.0))
                (f32.store (i32.add (i32.const 2124) (i32.mul (local.get $i) (i32.const 80))) (f32.const 1.0))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $drw (i32.lt_u (local.get $i) (i32.const 200))))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            ;; mesh upload command (28 bytes): op=1|tex=0, id=1, flags=0, vp=65536, vc=4096, ip=262144, ic=6144
            (i32.store (i32.const 1024) (i32.const 1))
            (i32.store (i32.const 1028) (i32.const 1))
            (i32.store (i32.const 1032) (i32.const 0))
            (i32.store (i32.const 1036) (i32.const 65536))
            (i32.store (i32.const 1040) (i32.const 4096))
            (i32.store (i32.const 1044) (i32.const 262144))
            (i32.store (i32.const 1048) (i32.const 6144))
            (i32.store (i32.const 20) (i32.const 28))
            (i32.store (i32.const 36) (i32.const 200))
            i32.const 1)
    )"#,
    )
    .unwrap()
}

fn build_indexed_2d_wasm() -> Vec<u8> {
    // 640x360 8-bit software-rendered TEX_INDEXED framebuffer updated every frame.
    wat::parse_str(
        r#"(module
        (memory (export "memory") 8 16)
        (global $tick (mut i32) (i32.const 0))
        (func (export "init") (param i32 i32) (result i32)
            (local $i i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            ;; tex_ops at 1024, palette+indices at 4096 (1024 B palette + 230400 B pixels)
            (i32.store (i32.const 24) (i32.const 1024))
            (loop $pal
                (i32.store (i32.add (i32.const 4096) (i32.shl (local.get $i) (i32.const 2)))
                    (i32.or (i32.const 0xff000000) (i32.mul (local.get $i) (i32.const 0x010101))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $pal (i32.lt_u (local.get $i) (i32.const 256))))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            (local $i i32)
            (local $t i32)
            (local.set $t (global.get $tick))
            (global.set $tick (i32.add (local.get $t) (i32.const 1)))
            ;; fill 230400 bytes in 4-byte chunks (57600 stores)
            (loop $px
                (i32.store (i32.add (i32.const 5120) (local.get $i))
                    (i32.mul (i32.and (i32.add (local.get $i) (local.get $t)) (i32.const 255)) (i32.const 0x01010101)))
                (local.set $i (i32.add (local.get $i) (i32.const 4)))
                (br_if $px (i32.lt_u (local.get $i) (i32.const 230400))))
            ;; tex op: op=1 | id=1<<16, size=640 | (360<<16), flags=TEX_NEAREST|TEX_INDEXED (9), ptr=4096
            (i32.store (i32.const 1024) (i32.const 0x00010001))
            (i32.store (i32.const 1028) (i32.const 0x01680280))
            (i32.store (i32.const 1032) (i32.const 9))
            (i32.store (i32.const 1036) (i32.const 4096))
            (i32.store (i32.const 28) (i32.const 16))
            i32.const 1)
    )"#,
    )
    .unwrap()
}

fn percentile(sorted: &[Duration], pct: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)].as_secs_f64() * 1000.0
}

fn bench_module(
    name: &str,
    wasm: &[u8],
    assets: &[(u32, &[u8])],
    memory_mib: u16,
    frames: usize,
) -> Result<()> {
    let cache = tempfile::tempdir()?;
    let t0 = Instant::now();
    let mut rt = Runtime::with_memory_limit_and_cache(
        wasm,
        42,
        assets,
        None,
        0,
        memory_mib,
        Some(cache.path()),
    )?;
    let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    // Wait briefly for background .cwasm persistence, then measure warm cached launch.
    for _ in 0..200 {
        let has_sha = std::fs::read_dir(cache.path())
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("sha256"));
        if has_sha {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let t1 = Instant::now();
    let _warm = Runtime::with_memory_limit_and_cache(
        wasm,
        42,
        assets,
        None,
        0,
        memory_mib,
        Some(cache.path()),
    )?;
    let warm_ms = t1.elapsed().as_secs_f64() * 1000.0;
    drop(_warm);

    let mut input = [0u8; 128];
    input[0..4].copy_from_slice(&1280u32.to_le_bytes());
    input[4..8].copy_from_slice(&720u32.to_le_bytes());
    input[8..12].copy_from_slice(&1.0f32.to_bits().to_le_bytes());
    let mut frame = Frame::default();
    for _ in 0..10 {
        rt.step_into(&input, 16.67, |_| Vec::new(), &mut frame)?;
    }
    let mut times = Vec::with_capacity(frames);
    let wall = Instant::now();
    for _ in 0..frames {
        let s = Instant::now();
        rt.step_into(&input, 16.67, |_| Vec::new(), &mut frame)?;
        times.push(s.elapsed());
    }
    let total_ms = wall.elapsed().as_secs_f64() * 1000.0;
    times.sort_unstable();
    let mean = total_ms / frames as f64;
    let p50 = percentile(&times, 0.50);
    let p95 = percentile(&times, 0.95);
    println!(
        "{name:18} cold={cold_ms:7.2}ms  warm={warm_ms:6.2}ms  mean={mean:7.3}ms  p50={p50:7.3}ms  p95={p95:7.3}ms  ({frames} frames)"
    );
    Ok(())
}

fn bench_planet_b_landing(wasm: &[u8], assets: &[(u32, &[u8])], memory_mib: u16) -> Result<()> {
    let mut rt = Runtime::with_memory_limit(wasm, 42, assets, None, 0, memory_mib)?;
    let mut input = [0u8; 128];
    input[0..4].copy_from_slice(&1280u32.to_le_bytes());
    input[4..8].copy_from_slice(&720u32.to_le_bytes());
    input[8..12].copy_from_slice(&1.0f32.to_bits().to_le_bytes());
    input[12..16].copy_from_slice(&(1u32 << 2).to_le_bytes()); // focused
    let mut frame = Frame::default();
    let mut orbit_times = Vec::with_capacity(60);
    for i in 0..60 {
        let t = (i as f64) * 0.01667;
        input[80..88].copy_from_slice(&t.to_le_bytes());
        let s = Instant::now();
        rt.step_into(&input, 16.67, |_| Vec::new(), &mut frame)?;
        orbit_times.push(s.elapsed());
    }
    orbit_times.sort_unstable();
    let orbit_mean = orbit_times.iter().map(Duration::as_secs_f64).sum::<f64>() * 1000.0 / 60.0;
    println!(
        "{:18} mean={orbit_mean:7.3}ms  p50={:7.3}ms  p95={:7.3}ms  max={:7.3}ms  (60 frames)",
        "PlanetB_orbit60",
        percentile(&orbit_times, 0.50),
        percentile(&orbit_times, 0.95),
        percentile(&orbit_times, 1.0),
    );
    // Press Enter (bit 20) to land on Mossfall and step 210 landing frames.
    let mut land_times = Vec::with_capacity(210);
    let mut max_draws = 0usize;
    let mut mesh_uploads = 0usize;
    for i in 0..210 {
        let t = ((60 + i) as f64) * 0.01667;
        input[80..88].copy_from_slice(&t.to_le_bytes());
        let enter: u32 = if i == 0 { 1 << 20 } else { 0 };
        input[16..20].copy_from_slice(&enter.to_le_bytes());
        input[24..28].copy_from_slice(&enter.to_le_bytes());
        let s = Instant::now();
        rt.step_into(&input, 16.67, |_| Vec::new(), &mut frame)?;
        land_times.push(s.elapsed());
        max_draws = max_draws.max(frame.draws.len());
        mesh_uploads += frame.meshes.len();
    }
    land_times.sort_unstable();
    let land_mean = land_times.iter().map(Duration::as_secs_f64).sum::<f64>() * 1000.0 / 210.0;
    println!(
        "{:18} mean={land_mean:7.3}ms  p50={:7.3}ms  p95={:7.3}ms  max={:7.3}ms  draws={max_draws} meshUp={mesh_uploads}",
        "PlanetB_land210",
        percentile(&land_times, 0.50),
        percentile(&land_times, 0.95),
        percentile(&land_times, 1.0),
    );
    Ok(())
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let mut dump_dir: Option<PathBuf> = None;
    let mut game_dir: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--dump-wasm" => dump_dir = args.next().map(PathBuf::from),
            "--game" => game_dir = args.next().map(PathBuf::from),
            other => anyhow::bail!("Unknown arg: {other}"),
        }
    }

    let cases = [
        ("simd_compute", build_compute_wasm(), 60),
        ("scalar_loop", build_scalar_wasm(), 60),
        ("dynamic_mesh", build_dynamic_mesh_wasm(), 120),
        ("indexed_2d_640p", build_indexed_2d_wasm(), 120),
    ];

    if let Some(dir) = dump_dir {
        std::fs::create_dir_all(&dir)?;
        for (name, wasm, _) in &cases {
            std::fs::write(dir.join(format!("{name}.wasm")), wasm)?;
        }
    }

    for (name, wasm, frames) in &cases {
        bench_module(name, wasm, &[], 128, *frames)?;
    }

    if let Some(dir) = game_dir {
        let pkg = Package::open(&dir)?;
        let (packs, _images) = pkg.assets()?;
        bench_module(
            &pkg.manifest.title,
            pkg.source(),
            &packs,
            pkg.manifest.memory_mib,
            60,
        )?;
        bench_planet_b_landing(pkg.source(), &packs, pkg.manifest.memory_mib)?;
    }
    Ok(())
}
