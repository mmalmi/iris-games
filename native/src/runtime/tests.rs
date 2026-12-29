use super::*;
use crate::frame::Hud;

pub(crate) fn guest(init: &str, step: &str, extra: &str) -> Vec<u8> {
    guest_with_max(init, step, extra, 4)
}

pub(crate) fn guest_with_max(init: &str, step: &str, extra: &str, max_pages: u32) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(module
        (memory (export "memory") 1 {max_pages})
        (func (export "init") (param i32 i32) (result i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            {init}
            i32.const 0)
        (func (export "step") (param f32) (result i32) {step} i32.const 1)
        {extra}
    )"#
    ))
    .unwrap()
}

fn run(wasm: &[u8]) -> Result<Runtime> {
    Runtime::new(wasm, 1, &[], None, 0)
}

#[test]
fn guest_receives_coarse_clock_alongside_elapsed_time() -> Result<()> {
    let mut game = run(&guest("", "", ""))?;
    let mut input = [0; 128];
    input[12] = 4;
    input[80..88].copy_from_slice(&1234.5f64.to_le_bytes());
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
    };
    let start = now();
    game.step(&input, 16., |_| vec![])?;
    let bytes = game.read_memory_for_test(128, 128);
    assert_eq!(&bytes[12..16], &2052u32.to_le_bytes());
    assert_eq!(&bytes[80..88], &input[80..88]);
    let seconds = u32::from_le_bytes(bytes[88..92].try_into().unwrap());
    assert!((start..=now()).contains(&u64::from(seconds)));
    Ok(())
}

#[test]
fn executes_deterministic_simd128_and_decodes_hud_clip_and_palette() -> Result<()> {
    let code = guest(
        "",
        r#"
        (local $v v128)
        (local.set $v (i32x4.add (v128.const i32x4 10 20 30 40) (v128.const i32x4 1 2 3 4)))
        ;; Emit HUD_CLIP (op=4, 20 B) + HUD_RECT (op=1, 24 B) carrying SIMD sum in rgba.
        (i32.store (i32.const 40) (i32.const 512))
        (i32.store (i32.const 44) (i32.const 44))
        (i32.store (i32.const 512) (i32.const 4))
        (f32.store (i32.const 516) (f32.const 4.0))
        (f32.store (i32.const 520) (f32.const 8.0))
        (f32.store (i32.const 524) (f32.const 100.0))
        (f32.store (i32.const 528) (f32.const 50.0))
        (i32.store (i32.const 532) (i32.const 1))
        (f32.store (i32.const 536) (f32.const 0.0))
        (f32.store (i32.const 540) (f32.const 0.0))
        (f32.store (i32.const 544) (f32.const 10.0))
        (f32.store (i32.const 548) (f32.const 10.0))
        (i32.store (i32.const 552) (i32x4.extract_lane 2 (local.get $v)))
        ;; Request SCENE_GPU | SCENE_GPU_PALETTE with 4096 + 64 B uniform+palette slab.
        (i32.store (i32.const 332) (i32.const 768))
        (i32.store (i32.const 376) (i32.const 1024))
        (i32.store (i32.const 380) (i32.const 4160))
        "#,
        "",
    );
    let mut game = run(&code)?;
    let frame = game.step(&[0; 128], 16.0, |_| vec![])?;
    assert_eq!(frame.uniforms.len(), 4160);
    assert!(matches!(
        frame.hud.as_slice(),
        [Hud::Clip { xywh }, Hud::Rect { color: 33, .. }] if *xywh == [4.0, 8.0, 100.0, 50.0]
    ));

    // SCENE_GPU alone accepts up to 65456 B and rejects 65472 B (grow memory to 2 pages so 1024 + 65472 fits).
    let wide = guest(
        "(drop (memory.grow (i32.const 1)))",
        r#"
        (i32.store (i32.const 332) (i32.const 256))
        (i32.store (i32.const 376) (i32.const 1024))
        (i32.store (i32.const 380) (i32.const 65456))
        "#,
        "",
    );
    let mut wide_game = run(&wide)?;
    assert_eq!(
        wide_game.step(&[0; 128], 16.0, |_| vec![])?.uniforms.len(),
        65456
    );
    let too_wide = guest(
        "(drop (memory.grow (i32.const 1)))",
        r#"
        (i32.store (i32.const 332) (i32.const 256))
        (i32.store (i32.const 376) (i32.const 1024))
        (i32.store (i32.const 380) (i32.const 65472))
        "#,
        "",
    );
    let mut bad_game = run(&too_wide)?;
    assert!(
        bad_game
            .step(&[0; 128], 16.0, |_| vec![])?
            .uniforms
            .is_empty()
    );
    Ok(())
}

#[test]
fn rejects_capabilities_and_unbounded_resources() {
    for (wat, detail) in [
        (r#"(import "host" "f" (func))"#, "imports"),
        ("(func $start) (start $start)", "start function"),
        ("(table 2 funcref)", "funcref"),
        ("(memory 1)", "bounded"),
        ("(memory 1 2049)", "bounded"),
        ("(memory 1 2 shared)", "bounded"),
    ] {
        let module = wat::parse_str(format!("(module {wat})")).unwrap();
        let err = run(&module).err().unwrap().to_string();
        assert!(err.contains(detail), "{err}");
    }
    assert!(
        run(&guest(
            "",
            "",
            r#"(func (export "write_save") (result f32) f32.const 0)"#
        ))
        .is_err()
    );
    assert!(run(&guest("", "", "(func (param funcref))")).is_err());
}

#[test]
fn memory_limits_apply_to_module_maximum_and_growth() {
    let start = |code: &[u8], limit| Runtime::with_memory_limit(code, 1, &[], None, 0, limit);
    let large = guest_with_max("", "", "", 4096);
    assert!(run(&large).is_err());
    assert!(start(&large, 255).is_err());
    assert!(start(&large, 256).is_ok());
    assert!(start(&guest_with_max("", "", "", 4097), 256).is_err());
    assert!(start(&guest_with_max("", "", "", 17), 1).is_err());
    assert!(start(&guest_with_max("", "", "", 8192), 512).is_ok());
    assert!(start(&guest_with_max("", "", "", 8193), 512).is_err());
    assert!(start(&guest_with_max("", "", "", 32768), 2048).is_ok());
    assert!(start(&guest_with_max("", "", "", 32769), 2048).is_err());
    for bad in [0, 2049, u16::MAX] {
        assert!(start(&guest("", "", ""), bad).is_err());
    }
    let unbounded = wat::parse_str("(module (memory 1))").unwrap();
    let err = start(&unbounded, 256).err().unwrap().to_string();
    assert!(err.contains("bounded"), "{err}");

    // Start at one page, grow to exactly 1 MiB, and fail the next page.
    let code = guest_with_max(
        r#"(if (i32.ne (memory.grow (i32.const 15)) (i32.const 1)) (then unreachable))
           (if (i32.ne (memory.grow (i32.const 1)) (i32.const -1)) (then unreachable))"#,
        "",
        "",
        16,
    );
    let game = start(&code, 1).unwrap();
    assert_eq!(game.memory_bytes(), 1024 * 1024);
}

#[test]
fn player_uses_package_memory_limit() {
    use crate::{app::Player, package::Package};
    use std::collections::BTreeMap;
    let saves = tempfile::tempdir().unwrap();
    let launch = |pages: u32, memory_mib: u16| {
        let json = serde_json::json!({
            "engine": "wasm-v1", "title": "X", "objective": "Y", "memoryMiB": memory_mib
        });
        let pkg = Package::from_files(BTreeMap::from([
            ("game.json".into(), serde_json::to_vec(&json).unwrap()),
            ("game.wasm".into(), guest_with_max("", "", "", pages)),
        ]))?;
        Player::new(pkg, saves.path(), "")
    };
    assert!(launch(4096, 256).is_ok());
    assert!(launch(17, 1).is_err());
}

#[test]
fn handles_memory_growth_and_resets_stale_output() {
    let code = guest(
        "",
        r#"
        (if (i32.eq (memory.size) (i32.const 1)) (then
            (drop (memory.grow (i32.const 1)))
            (i32.store (i32.const 40) (i32.const 65536))
            (i32.store (i32.const 44) (i32.const 24))
            (i32.store (i32.const 65536) (i32.const 1))
            (i32.store (i32.const 65556) (i32.load (i32.const 128)))
        ))"#,
        "",
    );
    let mut game = run(&code).unwrap();
    let frame = game.step(&[9; 128], 16.0, |_| vec![]).unwrap();
    assert!(matches!(
        frame.hud.as_slice(),
        [Hud::Rect {
            color: 0x09090909,
            ..
        }]
    ));
    assert!(
        game.step(&[0; 128], 16.0, |_| vec![])
            .unwrap()
            .hud
            .is_empty()
    );
}

#[test]
fn untrusted_pointers_lengths_and_loops_stay_interruptible() {
    let mut game = run(&guest("", "(loop br 0)", "")).unwrap();
    let frame = game
        .step_for(&[0; 128], 16.0, |_| vec![], Duration::from_millis(15))
        .unwrap();
    assert_eq!(frame.flags, 0);
    assert!(game.is_stepping());
    assert!(game.busy_elapsed().is_some());
    game.cancel();
    let err = game
        .step_for(&[0; 128], 16.0, |_| vec![], Duration::MAX)
        .unwrap_err();
    assert!(format!("{err:#}").contains("Game stopped"), "{err:#}");
    assert!(!game.is_stepping());
    for bad in [
        "(i32.store (i32.const 8) (i32.const -4))",
        "(i32.store (i32.const 36) (i32.const 32769))",
        "(i32.store (i32.const 44) (i32.const 1))",
        "(i32.store (i32.const 60) (i32.const -1))",
        "(i32.store (i32.const 92) (i32.const 1))",
        "(i32.store (i32.const 76) (i32.const 8))",
        "(i32.store (i32.const 40) (i32.const 512)) (i32.store (i32.const 44) (i32.const 28))
         (i32.store (i32.const 512) (i32.const 3)) (i32.store (i32.const 532) (i32.const -1))
         (i32.store (i32.const 536) (i32.const 3))",
    ] {
        let mut game = run(&guest("", bad, "")).unwrap();
        assert!(game.step(&[0; 128], 16.0, |_| vec![]).is_err(), "{bad}");
    }
}

#[test]
fn save_and_network_bytes_are_scoped_to_their_buffers() {
    let module = guest(
        r#"
        (i32.store (i32.const 56) (i32.const 512)) (i32.store (i32.const 60) (i32.const 12))
        (i32.store (i32.const 68) (i32.const 512)) (i32.store (i32.const 72) (i32.const 12))
        (i32.store (i32.const 80) (i32.const 768)) (i32.store (i32.const 84) (i32.const 3))
    "#,
        "(i32.store (i32.const 76) (i32.load (i32.const 64)))",
        r#"
        (func (export "load_save") (param i32) (result i32) i32.const 1)
        (func (export "write_save") (result i32) i32.const 3)
    "#,
    );
    let mut game = Runtime::new(&module, 42, &[], Some(b"xyz"), 1).unwrap();
    assert_eq!(game.save().unwrap().unwrap(), b"xyz");
    let packet = [1, 0, 1, 1, 3, 0, 0, 0, 1, 2, 3, 0];
    let frame = game
        .step(&[0; 128], 16.0, |cap| {
            assert_eq!(cap, 12);
            packet.to_vec()
        })
        .unwrap();
    assert_eq!(frame.net, packet);
    assert!(game.step(&[0; 128], 16.0, |_| vec![1; 13]).is_err());
    assert!(game.step(&[0; 128], 16.0, |_| vec![1; 12]).is_err());
    assert!(Runtime::new(&module, 42, &[], Some(b"xyzw"), 1).is_err());
}

#[test]
fn binary_assets_require_both_hooks_and_game_approval() -> Result<()> {
    let alloc = r#"(func (export "alloc_asset") (param i32) (result i32) i32.const 768)"#;
    let load = r#"(func (export "load_asset") (param i32 i32 i32) (result i32)
        (i32.eq (i32.load8_u (local.get 1)) (i32.const 42)))"#;
    let start =
        |hooks: &str, value| Runtime::new(&guest("", "", hooks), 1, &[(1, &[value])], None, 0);
    for hooks in [alloc, load] {
        assert!(start(hooks, 42).is_err());
    }
    let both = format!("{alloc}{load}");
    assert!(start(&both, 0).is_err());
    start(&both, 42)?;
    Ok(())
}

#[test]
fn large_asset_decoding_resumes_without_banking_fuel_for_saves() -> Result<()> {
    // A real byte-wise pass over a 2 MiB pack crosses the interpreter slice.
    let module = guest_with_max(
        "",
        "",
        r#"(func (export "alloc_asset") (param i32) (result i32)
               (drop (memory.grow (i32.const 32))) i32.const 65536)
           (func (export "load_asset") (param i32 i32 i32) (result i32)
               (local $sum i32)
               (loop $bytes
                   (local.set $sum (i32.add (local.get $sum) (i32.load8_u (local.get 1))))
                   (local.set 1 (i32.add (local.get 1) (i32.const 1)))
                   (br_if $bytes (local.tee 2 (i32.sub (local.get 2) (i32.const 1)))))
               (i32.eq (local.get $sum) (i32.const 2097152)))"#,
        33,
    );
    let game = Runtime::new(&module, 1, &[(1, &vec![1; 2 * 1024 * 1024])], None, 0)?;
    assert!(!game.is_stepping());
    assert!(game.busy_elapsed().is_none());
    Ok(())
}

#[test]
fn suspended_step_keeps_one_input_and_hides_partial_output() -> Result<()> {
    let code = guest(
        "(i32.store (i32.const 80) (i32.const 768)) (i32.store (i32.const 84) (i32.const 4))",
        r#"(local $count i32)
           (if (i32.eqz (i32.load8_u (i32.const 128))) (then (return (i32.const 7))))
           (local.set $count (i32.const 60000000))
           (loop $work
               (i32.store (i32.const 1024) (local.get $count))
               (br_if $work (local.tee $count (i32.sub (local.get $count) (i32.const 1)))))
           (i32.store (i32.const 768) (i32.load (i32.const 128)))"#,
        r#"(func (export "write_save") (result i32) i32.const 4)"#,
    );
    let mut game = run(&code)?;
    // Request lock and save, then suspend a long step that will release the pointer.
    assert_eq!(game.step(&[0; 128], 16.0, |_| vec![])?.flags, 7);
    let first = game.step_for(&[9; 128], 16.0, |_| vec![], Duration::ZERO)?;
    assert_eq!(first.flags, STEP_POINTER_LOCK);
    assert!(game.is_stepping());
    assert!(game.busy_elapsed().is_some());
    assert!(game.save()?.is_none());
    while game.is_stepping() {
        let frame = game.step(&[7; 128], 16.0, |_| panic!("inbox consumed twice"))?;
        assert_eq!(
            frame.flags,
            if game.is_stepping() {
                STEP_POINTER_LOCK
            } else {
                1
            }
        );
    }
    assert!(game.busy_elapsed().is_none());
    assert_eq!(game.save()?.unwrap(), [9; 4]);
    Ok(())
}

#[test]
fn restoring_a_world_is_metered_separately_from_init() -> Result<()> {
    let module = guest(
        "(i32.store (i32.const 80) (i32.const 768)) (i32.store (i32.const 84) (i32.const 1))",
        "",
        r#"(func (export "load_save") (param i32) (result i32)
              (local $i i32)
              (local.set $i (i32.const 40000000))
              (loop $rebuild
                (i32.store (i32.const 512) (i32.add (local.get $i) (i32.load (i32.const 512))))
                (br_if $rebuild (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))
              (i32.load8_u (i32.const 768)))"#,
    );
    let game = Runtime::new(&module, 1, &[], Some(&[1]), 0)?;
    assert!(!game.is_stepping());
    Ok(())
}

#[test]
fn slow_and_stuck_games_yield_pause_and_cancel_cleanly() -> Result<()> {
    // 1. An infinite loop inside init() cancels immediately via CancelToken.
    let cancel = CancelToken::new();
    let trigger = cancel.clone();
    let stopper = thread::spawn(move || {
        thread::sleep(Duration::from_millis(30));
        trigger.cancel();
    });
    let stuck_init = guest("(loop br 0)", "", "");
    let init_err = Runtime::with_options(
        &stuck_init,
        1,
        &[],
        None,
        0,
        DEFAULT_MEMORY_MIB,
        None,
        cancel,
    )
    .err()
    .expect("cancelled init must return an error");
    stopper.join().unwrap();
    assert!(format!("{init_err:#}").contains("Game stopped"), "{init_err:#}");

    // 2. An infinite loop inside step() yields cleanly, pauses without trapping, and exits on Drop.
    let code = guest(
        "",
        r#"(if (i32.eq (i32.load8_u (i32.const 128)) (i32.const 1)) (then (loop br 0)))"#,
        "",
    );
    let mut game = run(&code)?;
    game.step(&[0; 128], 16.0, |_| vec![])?;
    let mut stuck = [0u8; 128];
    stuck[0] = 1;
    let yielded = game.step_for(&stuck, 16.0, |_| vec![], Duration::from_millis(15))?;
    assert_eq!(yielded.flags, 0);
    assert!(game.is_stepping());
    game.set_paused(true);
    let still_yielded = game.step_for(&stuck, 16.0, |_| vec![], Duration::from_millis(15))?;
    assert_eq!(still_yielded.flags, 0);
    assert!(game.is_stepping());
    // Dropping while paused mid-infinite-loop must wake, interrupt, and join promptly.
    drop(game);

    // 3. Non-blocking begin_save() yields on slow write_save() and cancels cleanly on Drop.
    let stuck_save = guest(
        "(i32.store (i32.const 80) (i32.const 768)) (i32.store (i32.const 84) (i32.const 4))",
        "",
        r#"(func (export "write_save") (result i32) (loop br 0) i32.const 0)"#,
    );
    let mut saving_game = run(&stuck_save)?;
    assert!(saving_game.begin_save());
    assert!(saving_game.is_stepping());
    let frame = saving_game.step_for(&[0; 128], 16.0, |_| vec![], Duration::from_millis(15))?;
    assert_eq!(frame.flags, 0);
    assert!(saving_game.is_stepping());
    drop(saving_game);
    Ok(())
}

#[test]
fn save_succeeds_while_paused_and_times_out_if_write_save_hangs() -> Result<()> {
    // 1. Opening the Shift+Tab overlay pauses a solo game; quitting calls save()
    // while paused and must persist bytes promptly instead of deadlocking.
    let saveable = guest(
        r#"(i32.store (i32.const 80) (i32.const 768))
           (i32.store (i32.const 84) (i32.const 4))
           (i32.store (i32.const 768) (i32.const 0x44434241))"#,
        "",
        r#"(func (export "write_save") (result i32) i32.const 4)"#,
    );
    let mut game = run(&saveable)?;
    game.step(&[0; 128], 16.0, |_| vec![])?;
    game.set_paused(true);
    let started = Instant::now();
    let saved = game.save()?.expect("paused save should return bytes");
    assert_eq!(saved, b"ABCD");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "paused save took {:?}",
        started.elapsed()
    );
    drop(game);

    // 2. A write_save that runs across multiple epoch ticks while paused must still
    // finish without stalling inside epoch_deadline_callback.
    let slow_save = guest(
        r#"(i32.store (i32.const 80) (i32.const 768))
           (i32.store (i32.const 84) (i32.const 4))
           (i32.store (i32.const 768) (i32.const 0x214b4f21))"#,
        "",
        r#"(func (export "write_save") (result i32)
            (local $i i32)
            (loop $l
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $l (i32.lt_u (local.get $i) (i32.const 4000000))))
            i32.const 4)"#,
    );
    let mut slow_game = run(&slow_save)?;
    slow_game.set_paused(true);
    assert_eq!(
        slow_game
            .save_with_timeout(Duration::from_secs(2))?
            .as_deref(),
        Some(b"!OK!".as_slice())
    );
    drop(slow_game);

    // 3. An infinite loop inside write_save while paused must time out promptly
    // so quitting the game never freezes the desktop app.
    let stuck_save = guest(
        "(i32.store (i32.const 80) (i32.const 768)) (i32.store (i32.const 84) (i32.const 4))",
        "",
        r#"(func (export "write_save") (result i32) (loop br 0) i32.const 0)"#,
    );
    let mut hung = run(&stuck_save)?;
    hung.set_paused(true);
    let started = Instant::now();
    let err = hung
        .save_with_timeout(Duration::from_millis(120))
        .expect_err("infinite write_save must time out");
    assert!(
        format!("{err:#}").contains("timed out"),
        "expected timeout error, got {err:#}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "timed-out save took {:?}",
        started.elapsed()
    );
    drop(hung);
    Ok(())
}

#[test]
fn quit_and_menu_flags_require_fresh_host_input() -> Result<()> {
    // Always return STEP_RENDER | STEP_OPEN_MULTIPLAYER | STEP_QUIT (25), even
    // after tampering with the guest's writable copy of the input packet.
    let module = wat::parse_str(
        r#"(module
        (memory (export "memory") 1 4)
        (func (export "init") (param i32 i32) (result i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            (i32.store (i32.const 140) (i32.const 36))
            (i32.store (i32.const 156) (i32.const 1024))
            i32.const 25)
    )"#,
    )
    .unwrap();
    let mut game = run(&module)?;

    // Held keys without a fresh press edge cannot quit or open the menu.
    let mut held_only = [0u8; 128];
    held_only[12..16].copy_from_slice(&(4u32 | INPUT_MULTIPLAYER_MENU | INPUT_QUIT).to_le_bytes());
    held_only[20..24].copy_from_slice(&(1u32 << 10).to_le_bytes());
    assert_eq!(game.step(&held_only, 16.0, |_| vec![])?.flags, 1);

    // Fresh key press without capability flags blocks both menu (8) and quit (16).
    let mut no_caps = [0u8; 128];
    no_caps[12..16].copy_from_slice(&4u32.to_le_bytes());
    no_caps[28..32].copy_from_slice(&(1u32 << 10).to_le_bytes());
    assert_eq!(game.step(&no_caps, 16.0, |_| vec![])?.flags, 1);

    // Fresh key press with INPUT_MULTIPLAYER_MENU allows menu (8) but blocks quit (16).
    let mut mp_only = no_caps;
    mp_only[12..16].copy_from_slice(&(4u32 | INPUT_MULTIPLAYER_MENU).to_le_bytes());
    assert_eq!(
        game.step(&mp_only, 16.0, |_| vec![])?.flags,
        1 | STEP_OPEN_MULTIPLAYER
    );

    // Fresh key press with both capability flags allows menu (8) and quit (16).
    let mut press_y = no_caps;
    press_y[12..16].copy_from_slice(&(4u32 | INPUT_MULTIPLAYER_MENU | INPUT_QUIT).to_le_bytes());
    assert_eq!(
        game.step(&press_y, 16.0, |_| vec![])?.flags,
        1 | STEP_OPEN_MULTIPLAYER | STEP_QUIT
    );

    // Fresh mouse click (bit 8) with both capability flags also allows menu and quit.
    let mut click = [0u8; 128];
    click[12..16].copy_from_slice(&(4u32 | INPUT_MULTIPLAYER_MENU | INPUT_QUIT).to_le_bytes());
    click[52..56].copy_from_slice(&(1u32 << 8).to_le_bytes());
    assert_eq!(
        game.step(&click, 16.0, |_| vec![])?.flags,
        1 | STEP_OPEN_MULTIPLAYER | STEP_QUIT
    );

    // Yielded steps preserve the starting input's action mask on resume.
    let slow = wat::parse_str(
        r#"(module
        (memory (export "memory") 1 4)
        (func (export "init") (param i32 i32) (result i32)
            (i32.store (i32.const 0) (i32.const 0x5741534d))
            (i32.store (i32.const 4) (i32.const 1))
            (i32.store (i32.const 8) (i32.const 128))
            (i32.store (i32.const 12) (i32.const 256))
            i32.const 0)
        (func (export "step") (param f32) (result i32)
            (local $count i32)
            (local.set $count (i32.const 60000000))
            (loop $work
                (i32.store (i32.const 1024) (local.get $count))
                (br_if $work (local.tee $count (i32.sub (local.get $count) (i32.const 1)))))
            i32.const 17)
    )"#,
    )
    .unwrap();
    let mut slow_game = run(&slow)?;
    let first = slow_game.step_for(&press_y, 16.0, |_| vec![], Duration::ZERO)?;
    assert_eq!(first.flags, 0);
    assert!(slow_game.is_stepping());
    let mut final_flags = 0;
    while slow_game.is_stepping() {
        final_flags = slow_game.step(&[0u8; 128], 16.0, |_| vec![])?.flags;
    }
    assert_eq!(final_flags, 1 | STEP_QUIT);
    Ok(())
}

#[test]
fn suspended_step_preserves_elapsed_dt_for_next_step() -> Result<()> {
    // Store each step's dt argument as f32 bits in scene[0] (offset 256).
    // When input[0] != 0, burn enough fuel to yield once under Duration::ZERO.
    let code = guest(
        "",
        r#"(local $count i32)
           (i32.store (i32.const 256) (i32.reinterpret_f32 (local.get 0)))
           (if (i32.load8_u (i32.const 128)) (then
               (local.set $count (i32.const 60000000))
               (loop $work
                   (i32.store (i32.const 1024) (local.get $count))
                   (br_if $work (local.tee $count (i32.sub (local.get $count) (i32.const 1)))))))"#,
        "",
    );
    let mut game = run(&code)?;
    let yielded = game.step_for(&[1; 128], 16.0, |_| vec![], Duration::ZERO)?;
    assert_eq!(yielded.flags, 0);
    assert!(game.is_stepping());

    // Resume passes 30 ms of wall time; that dt must not be dropped.
    let mut resume_dt_sum = 0.0f32;
    while game.is_stepping() {
        let frame = game.step(&[0; 128], 30.0, |_| vec![])?;
        resume_dt_sum += 30.0;
        if !game.is_stepping() {
            assert_eq!(f32::from_bits(frame.scene[0]), 16.0);
        }
    }
    let next = game.step(&[0; 128], 16.0, |_| vec![])?;
    let expected = (resume_dt_sum + 16.0).min(100.0);
    assert_eq!(f32::from_bits(next.scene[0]), expected);
    Ok(())
}

#[test]
fn indexed_texture_upload_expands_palette_and_validates_flags() -> Result<()> {
    // Upload a 2x1 TEX_NEAREST | TEX_INDEXED (9) texture at offset 1024 (palette 1024..2048, indices 2048..2050).
    let code = guest(
        "",
        r#"
        (i32.store (i32.const 24) (i32.const 512))
        (i32.store (i32.const 28) (i32.const 16))
        (i32.store (i32.const 512) (i32.const 0x00010001))
        (i32.store (i32.const 516) (i32.const 0x00010002))
        (i32.store (i32.const 520) (i32.const 9))
        (i32.store (i32.const 524) (i32.const 1024))
        (i32.store (i32.const 1036) (i32.const 0xff332211))
        (i32.store (i32.const 1044) (i32.const 0xffccbb00))
        (i32.store8 (i32.const 2048) (i32.const 3))
        (i32.store8 (i32.const 2049) (i32.const 5))
        "#,
        "",
    );
    let mut game = run(&code)?;
    let frame = game.step(&[0; 128], 16.0, |_| vec![])?;
    assert_eq!(frame.textures.len(), 1);
    let tex = &frame.textures[0];
    assert_eq!((tex.id, tex.width, tex.height, tex.flags), (1, 2, 1, 9));
    assert_eq!(tex.rgba.len(), 1026);
    assert_eq!(&tex.rgba[12..16], &[0x11, 0x22, 0x33, 0xff]);
    assert_eq!(&tex.rgba[20..24], &[0x00, 0xbb, 0xcc, 0xff]);
    assert_eq!(&tex.rgba[1024..1026], &[3, 5]);

    // Reject TEX_INDEXED without TEX_NEAREST (8) or with TEX_MIPMAP (13).
    for bad_flags in [8u32, 13u32] {
        let bad = guest(
            "",
            &format!(
                r#"
                (i32.store (i32.const 24) (i32.const 512))
                (i32.store (i32.const 28) (i32.const 16))
                (i32.store (i32.const 512) (i32.const 0x00010001))
                (i32.store (i32.const 516) (i32.const 0x00010002))
                (i32.store (i32.const 520) (i32.const {bad_flags}))
                (i32.store (i32.const 524) (i32.const 1024))
                "#
            ),
            "",
        );
        let mut g = run(&bad)?;
        assert!(g.step(&[0; 128], 16.0, |_| vec![]).is_err(), "{bad_flags}");
    }
    Ok(())
}

#[test]
fn cwasm_disk_cache_hits_and_rebuilds_on_corruption() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = build_engine()?;
    let wasm = guest("", "", "");
    let (_mod1, hit1) = cache::load_or_compile_sync(&engine, &wasm, 128, dir.path())?;
    assert!(!hit1);
    let (_mod2, hit2) = cache::load_or_compile_sync(&engine, &wasm, 128, dir.path())?;
    assert!(hit2);

    // Corrupt the cached .cwasm file; the integrity sidecar must reject it and recompile cleanly.
    let key = cache::cache_key(&engine, &wasm, 128);
    std::fs::write(dir.path().join(format!("{key}.cwasm")), b"corrupted")?;
    let (_mod3, hit3) = cache::load_or_compile_sync(&engine, &wasm, 128, dir.path())?;
    assert!(!hit3);

    // Full Runtime launch via cache directory runs cleanly.
    let mut rt =
        Runtime::with_memory_limit_and_cache(&wasm, 1, &[], None, 0, 128, Some(dir.path()))?;
    assert_eq!(rt.step(&[0; 128], 16.0, |_| vec![])?.flags, 1);
    Ok(())
}

#[test]
fn cwasm_disk_cache_handles_concurrent_access() -> Result<()> {
    use std::sync::{Arc, Barrier};
    let dir = tempfile::tempdir()?;
    let wasm = Arc::new(guest("", "", ""));
    let barrier = Arc::new(Barrier::new(8));
    let mut handles = Vec::new();
    for _ in 0..8 {
        let dir_path = dir.path().to_path_buf();
        let wasm = wasm.clone();
        let b = barrier.clone();
        handles.push(thread::spawn(move || -> Result<()> {
            let engine = build_engine()?;
            b.wait();
            for _ in 0..10 {
                let (_m, _hit) = cache::load_or_compile_sync(&engine, &wasm, 128, &dir_path)?;
            }
            Ok(())
        }));
    }
    for h in handles {
        h.join().unwrap()?;
    }
    let engine = build_engine()?;
    let (_m, hit) = cache::load_or_compile_sync(&engine, &wasm, 128, dir.path())?;
    assert!(hit);
    Ok(())
}
