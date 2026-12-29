//! Native wasm-v1 player powered by Wasmtime (Cranelift JIT + epoch interruption).
//! Each game gets an isolated engine, bounded 32-bit linear memory, zero imports,
//! no WASI, and a dedicated simulation thread so heavy steps never stall the UI.
mod abi;
pub(crate) mod cache;
pub mod lighting;
pub(crate) mod policy;
#[cfg(test)]
pub(crate) mod tests;

use crate::frame::Frame;
use anyhow::{Context, Result, anyhow, bail, ensure};
use std::{
    path::Path,
    sync::{
        Arc, Condvar, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use wasmtime::{
    Config, Engine, Instance, Memory, OptLevel, Store, StoreLimits, StoreLimitsBuilder, Trap,
    TypedFunc, UpdateDeadline, WasmBacktraceDetails, WasmParams,
};

pub(crate) const DEFAULT_MEMORY_MIB: u16 = 128;
pub(crate) const MAX_MEMORY_MIB: u16 = 2048;

pub(crate) fn check_memory_mib(mib: u16) -> Result<()> {
    ensure!(
        (1..=MAX_MEMORY_MIB).contains(&mib),
        "Expected memoryMiB from 1 to {MAX_MEMORY_MIB}"
    );
    Ok(())
}

// 50 ms epoch quantum with 2-tick deadline: normal 60 fps steps never enter the
// callback, while cancel/pause increment the epoch immediately for instant preemption.
const EPOCH_TICK_MS: u64 = 50;
const EPOCH_TICK: Duration = Duration::from_millis(EPOCH_TICK_MS);
const EPOCH_STEP_TICKS: u64 = 2;
const QUANTUM: Duration = Duration::from_millis(50);
const SAVE_TIMEOUT: Duration = Duration::from_secs(2);
const SIM_STACK_BYTES: usize = 8 * 1024 * 1024;

const STEP_POINTER_LOCK: u32 = 1 << 1;
const STEP_OPEN_MULTIPLAYER: u32 = 1 << 3;
const STEP_QUIT: u32 = 1 << 4;
const INPUT_MULTIPLAYER_MENU: u32 = 1 << 4;
const INPUT_QUIT: u32 = 1 << 5;

struct ControlState {
    paused: bool,
    cancelled: bool,
    save_deadline: Option<Instant>,
    engine: Option<Engine>,
}

struct Control {
    state: Mutex<ControlState>,
    wake: Condvar,
}

#[derive(Clone)]
pub struct CancelToken {
    inner: Arc<Control>,
}

struct SaveDeadlineGuard<'a>(&'a CancelToken);

impl Drop for SaveDeadlineGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.0.inner.state.lock().unwrap();
        guard.save_deadline = None;
    }
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Control {
                state: Mutex::new(ControlState {
                    paused: false,
                    cancelled: false,
                    save_deadline: None,
                    engine: None,
                }),
                wake: Condvar::new(),
            }),
        }
    }

    pub fn cancel(&self) {
        let mut guard = self.inner.state.lock().unwrap();
        guard.cancelled = true;
        if let Some(engine) = &guard.engine {
            for _ in 0..EPOCH_STEP_TICKS {
                engine.increment_epoch();
            }
        }
        self.inner.wake.notify_all();
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.state.lock().unwrap().cancelled
    }

    pub fn set_paused(&self, paused: bool) {
        let mut guard = self.inner.state.lock().unwrap();
        if guard.paused == paused {
            return;
        }
        guard.paused = paused;
        if paused {
            if let Some(engine) = &guard.engine {
                for _ in 0..EPOCH_STEP_TICKS {
                    engine.increment_epoch();
                }
            }
        } else {
            self.inner.wake.notify_all();
        }
    }

    fn attach_engine(&self, engine: &Engine) -> Result<()> {
        let mut guard = self.inner.state.lock().unwrap();
        guard.engine = Some(engine.clone());
        if guard.cancelled {
            for _ in 0..EPOCH_STEP_TICKS {
                engine.increment_epoch();
            }
            bail!("Game stopped");
        }
        Ok(())
    }

    fn begin_bounded_save(&self, deadline: Instant) -> SaveDeadlineGuard<'_> {
        let mut guard = self.inner.state.lock().unwrap();
        guard.save_deadline = Some(deadline);
        self.inner.wake.notify_all();
        SaveDeadlineGuard(self)
    }

    fn prepare_call(&self, store: &mut Store<StoreLimits>) -> Result<()> {
        let mut guard = self.inner.state.lock().unwrap();
        while guard.paused && !guard.cancelled {
            guard = self.inner.wake.wait(guard).unwrap();
        }
        if guard.cancelled {
            bail!("Game stopped");
        }
        store.set_epoch_deadline(EPOCH_STEP_TICKS);
        Ok(())
    }

    fn prepare_save_call(&self, store: &mut Store<StoreLimits>, bounded: bool) -> Result<()> {
        if !bounded {
            return self.prepare_call(store);
        }
        let guard = self.inner.state.lock().unwrap();
        if guard.cancelled {
            bail!("Game stopped");
        }
        if guard.save_deadline.is_some_and(|d| Instant::now() >= d) {
            bail!("Game save timed out");
        }
        store.set_epoch_deadline(EPOCH_STEP_TICKS);
        Ok(())
    }
}

fn step_action_mask(input: &[u8; 128]) -> u32 {
    let flags = u32::from_le_bytes(input[12..16].try_into().unwrap());
    let keys_pressed_lo = u32::from_le_bytes(input[24..28].try_into().unwrap());
    let keys_pressed_hi = u32::from_le_bytes(input[28..32].try_into().unwrap());
    let mouse_buttons = u32::from_le_bytes(input[52..56].try_into().unwrap());
    let fresh = keys_pressed_lo != 0 || keys_pressed_hi != 0 || (mouse_buttons & 0x700) != 0;
    if !fresh {
        return 0;
    }
    (if flags & INPUT_MULTIPLAYER_MENU != 0 {
        STEP_OPEN_MULTIPLAYER
    } else {
        0
    }) | (if flags & INPUT_QUIT != 0 {
        STEP_QUIT
    } else {
        0
    })
}

fn wasm_err(err: wasmtime::Error, label: &str) -> anyhow::Error {
    if err.downcast_ref::<Trap>() == Some(&Trap::Interrupt) {
        return anyhow!("Game stopped");
    }
    anyhow!("{label}: {err}")
}

fn build_engine() -> Result<Engine> {
    let mut config = Config::new();
    config
        .epoch_interruption(true)
        .cranelift_opt_level(OptLevel::Speed)
        .parallel_compilation(true)
        .debug_info(false)
        .wasm_backtrace_max_frames(None)
        .wasm_backtrace_details(WasmBacktraceDetails::Disable)
        .wasm_multi_value(false)
        .wasm_multi_memory(false)
        .wasm_simd(true)
        .wasm_relaxed_simd(false)
        .wasm_tail_call(false)
        .wasm_extended_const(false)
        .wasm_memory64(false)
        .wasm_custom_page_sizes(false);
    Engine::new(&config).map_err(|e| anyhow!("Failed to initialize WASM engine: {e}"))
}

// Single process-wide epoch ticker thread. Parks completely (0% CPU) when no guest
// call is actively executing, and increments each active runtime's isolated engine.
struct ActiveEntry {
    id: u64,
    engine: Engine,
}

struct TickerState {
    next_id: u64,
    active: Vec<ActiveEntry>,
}

struct EpochTicker {
    state: Mutex<TickerState>,
    wake: Condvar,
}

fn ticker() -> &'static Arc<EpochTicker> {
    static TICKER: OnceLock<Arc<EpochTicker>> = OnceLock::new();
    TICKER.get_or_init(|| {
        let ticker = Arc::new(EpochTicker {
            state: Mutex::new(TickerState {
                next_id: 1,
                active: Vec::new(),
            }),
            wake: Condvar::new(),
        });
        let bg = ticker.clone();
        // Spawn once for the process lifetime; thread sleeps on Condvar whenever idle.
        thread::Builder::new()
            .name("iris-wasm-epoch".into())
            .spawn(move || {
                let mut engines = Vec::new();
                loop {
                    {
                        let mut guard = bg.state.lock().unwrap();
                        while guard.active.is_empty() {
                            guard = bg.wake.wait(guard).unwrap();
                        }
                        engines.clear();
                        engines.extend(guard.active.iter().map(|e| e.engine.clone()));
                    }
                    thread::sleep(EPOCH_TICK);
                    for engine in &engines {
                        engine.increment_epoch();
                    }
                }
            })
            .expect("Failed to start WASM epoch ticker");
        ticker
    })
}

struct EpochGuard {
    id: u64,
}

impl EpochGuard {
    fn enter(engine: &Engine) -> Self {
        let t = ticker();
        let mut guard = t.state.lock().unwrap();
        let was_empty = guard.active.is_empty();
        let id = guard.next_id;
        guard.next_id = guard.next_id.wrapping_add(1).max(1);
        guard.active.push(ActiveEntry {
            id,
            engine: engine.clone(),
        });
        if was_empty {
            t.wake.notify_one();
        }
        Self { id }
    }
}

impl Drop for EpochGuard {
    fn drop(&mut self) {
        let t = ticker();
        let mut guard = t.state.lock().unwrap();
        if let Some(pos) = guard.active.iter().position(|e| e.id == self.id) {
            guard.active.swap_remove(pos);
        }
    }
}

fn run_call<P: WasmParams>(
    store: &mut Store<StoreLimits>,
    engine: &Engine,
    cancel: &CancelToken,
    function: &TypedFunc<P, u32>,
    args: P,
    label: &str,
) -> Result<u32> {
    cancel.prepare_call(store)?;
    let _guard = EpochGuard::enter(engine);
    function.call(store, args).map_err(|e| wasm_err(e, label))
}

struct Core {
    engine: Engine,
    cancel: CancelToken,
    store: Store<StoreLimits>,
    memory: Memory,
    header: usize,
    step: TypedFunc<f32, u32>,
    write_save: Option<TypedFunc<(), u32>>,
    alloc_asset: Option<TypedFunc<u32, u32>>,
    load_asset: Option<TypedFunc<(u32, u32, u32), u32>>,
    net_in_cap: usize,
    io_in_cap: usize,
}

impl Core {
    #[allow(clippy::too_many_arguments)]
    fn new(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
        cache_dir: Option<&Path>,
        cancel: CancelToken,
        on_stage: Option<&(dyn Fn(&str, f32) + Sync)>,
    ) -> Result<Self> {
        check_memory_mib(memory_mib)?;
        ensure!(!cancel.is_cancelled(), "Game stopped");
        let engine = build_engine()?;
        cancel.attach_engine(&engine)?;
        let phase_cb = |label: &str| {
            if let Some(cb) = on_stage {
                cb(label, 0.25);
            }
        };
        let module = cache::load_or_compile_with_progress(
            &engine,
            wasm,
            memory_mib,
            cache_dir,
            on_stage
                .is_some()
                .then_some(&phase_cb as &(dyn Fn(&str) + Sync)),
        )?;
        ensure!(!cancel.is_cancelled(), "Game stopped");
        if let Some(cb) = on_stage {
            cb("Starting WebAssembly…", 0.60);
        }
        let limits = StoreLimitsBuilder::new()
            .memories(1)
            .memory_size(usize::from(memory_mib) * 1024 * 1024)
            .build();
        let mut store = Store::new(&engine, limits);
        store.limiter(|limits| limits);
        let ctrl = cancel.inner.clone();
        store.epoch_deadline_callback(move |_store| {
            let mut guard = ctrl.state.lock().unwrap();
            if let Some(deadline) = guard.save_deadline {
                if guard.cancelled || Instant::now() >= deadline {
                    return Ok(UpdateDeadline::Interrupt);
                }
                return Ok(UpdateDeadline::Continue(EPOCH_STEP_TICKS));
            }
            while guard.paused && !guard.cancelled {
                guard = ctrl.wake.wait(guard).unwrap();
            }
            if guard.cancelled {
                return Ok(UpdateDeadline::Interrupt);
            }
            Ok(UpdateDeadline::Continue(EPOCH_STEP_TICKS))
        });

        let instance = {
            cancel.prepare_call(&mut store)?;
            let _guard = EpochGuard::enter(&engine);
            Instance::new(&mut store, &module, &[])
                .map_err(|e| wasm_err(e, "Game instantiation failed"))?
        };
        let memory = instance
            .get_memory(&mut store, "memory")
            .context("Missing game memory")?;
        let init = instance
            .get_typed_func::<(u32, u32), u32>(&mut store, "init")
            .map_err(|e| wasm_err(e, "Missing or invalid init export"))?;
        let step = instance
            .get_typed_func::<f32, u32>(&mut store, "step")
            .map_err(|e| wasm_err(e, "Missing or invalid step export"))?;
        let write_save = instance
            .get_export(&mut store, "write_save")
            .map(|_| {
                instance
                    .get_typed_func::<(), u32>(&mut store, "write_save")
                    .map_err(|e| wasm_err(e, "Invalid write_save export"))
            })
            .transpose()?;
        let load_save = instance
            .get_export(&mut store, "load_save")
            .map(|_| {
                instance
                    .get_typed_func::<u32, u32>(&mut store, "load_save")
                    .map_err(|e| wasm_err(e, "Invalid load_save export"))
            })
            .transpose()?;
        let alloc_asset = instance
            .get_export(&mut store, "alloc_asset")
            .map(|_| {
                instance
                    .get_typed_func::<u32, u32>(&mut store, "alloc_asset")
                    .map_err(|e| wasm_err(e, "Invalid alloc_asset export"))
            })
            .transpose()?;
        let load_asset = instance
            .get_export(&mut store, "load_asset")
            .map(|_| {
                instance
                    .get_typed_func::<(u32, u32, u32), u32>(&mut store, "load_asset")
                    .map_err(|e| wasm_err(e, "Invalid load_asset export"))
            })
            .transpose()?;

        if !assets.is_empty() {
            let (alloc, load) = alloc_asset
                .as_ref()
                .zip(load_asset.as_ref())
                .context("Missing binary asset exports")?;
            let total = assets.len();
            for (idx, (slot, bytes)) in assets.iter().enumerate() {
                if let Some(cb) = on_stage {
                    let frac = 0.60 + 0.22 * (idx as f32 / total as f32);
                    cb(&format!("Loading game assets ({}/{total})…", idx + 1), frac);
                }
                let len = u32::try_from(bytes.len())?;
                let ptr = run_call(
                    &mut store,
                    &engine,
                    &cancel,
                    alloc,
                    len,
                    "Game asset allocation failed",
                )?;
                memory
                    .write(&mut store, ptr as usize, bytes)
                    .map_err(|e| anyhow!("Asset memory write failed: {e}"))?;
                let accepted = run_call(
                    &mut store,
                    &engine,
                    &cancel,
                    load,
                    (*slot, ptr, len),
                    "Game asset loading failed",
                )?;
                ensure!(accepted != 0, "Game rejected binary asset");
            }
        }

        if let Some(cb) = on_stage {
            cb("Initializing game…", 0.84);
        }
        let header = run_call(
            &mut store,
            &engine,
            &cancel,
            &init,
            (seed, role),
            "Game initialization failed",
        )? as usize;

        let h = abi::header(memory.data(&store), header)?;
        let net_in_cap = h[15] as usize;
        let io_in_cap = h[26] as usize;

        if let (Some(load), Some(data)) = (load_save, save.filter(|s| !s.is_empty())) {
            if let Some(cb) = on_stage {
                cb("Restoring save…", 0.94);
            }
            ensure!(data.len() <= h[21] as usize, "Save exceeds game capacity");
            memory
                .write(&mut store, h[20] as usize, data)
                .map_err(|e| anyhow!("Save memory write failed: {e}"))?;
            let accepted = run_call(
                &mut store,
                &engine,
                &cancel,
                &load,
                data.len() as u32,
                "Game save restoration failed",
            )?;
            ensure!(accepted != 0, "Game rejected save");
        }
        if let Some(cb) = on_stage {
            cb("Game ready", 1.0);
        }

        Ok(Self {
            engine,
            cancel,
            store,
            memory,
            header,
            step,
            write_save,
            alloc_asset,
            load_asset,
            net_in_cap,
            io_in_cap,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_step(
        &mut self,
        input: &[u8; 128],
        step_dt: f32,
        inbox: &[u8],
        io_in: &[u8],
        allowed_actions: u32,
        frame: &mut Frame,
    ) -> Result<(u32, usize, usize, usize)> {
        let mem = self.memory.data_mut(&mut self.store);
        let h = abi::header(mem, self.header)?;
        let at = h[2] as usize;
        mem[at..at + 128].copy_from_slice(input);
        const INPUT_UNIX_SECONDS: u32 = 1 << 11;
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u32::try_from(d.as_secs()).ok())
            .unwrap_or_default();
        let mut flags = u32::from_le_bytes(input[12..16].try_into().unwrap());
        flags &= !INPUT_UNIX_SECONDS;
        if seconds > 0 {
            flags |= INPUT_UNIX_SECONDS;
        }
        mem[at + 12..at + 16].copy_from_slice(&flags.to_le_bytes());
        mem[at + 88..at + 92].copy_from_slice(&seconds.to_le_bytes());

        ensure!(inbox.len() <= h[15] as usize, "Network inbox overflow");
        if !inbox.is_empty() {
            let start = h[14] as usize;
            mem[start..start + inbox.len()].copy_from_slice(inbox);
        }
        mem[self.header + 64..self.header + 68]
            .copy_from_slice(&(inbox.len() as u32).to_le_bytes());

        let io_in_cap = h[26] as usize;
        let io_len = if io_in_cap > 0 && io_in.len() <= io_in_cap {
            if !io_in.is_empty() {
                let start = h[25] as usize;
                mem[start..start + io_in.len()].copy_from_slice(io_in);
            }
            io_in.len()
        } else {
            0
        };
        mem[self.header + 108..self.header + 112].copy_from_slice(&(io_len as u32).to_le_bytes());

        for offset in [20, 28, 36, 44, 52, 76, 92, 120] {
            mem[self.header + offset..self.header + offset + 4].fill(0);
        }

        let mut step_flags = run_call(
            &mut self.store,
            &self.engine,
            &self.cancel,
            &self.step,
            step_dt,
            "Game step failed",
        )?;

        // Check the host's original input packet, never the guest's writable copy.
        step_flags &= !(STEP_OPEN_MULTIPLAYER | STEP_QUIT) | allowed_actions;
        let data = self.memory.data(&self.store);
        let h_after = abi::header(data, self.header)?;
        self.net_in_cap = h_after[15] as usize;
        self.io_in_cap = h_after[26] as usize;
        abi::decode_into(data, self.header, step_flags, frame)?;
        Ok((step_flags, data.len(), self.net_in_cap, self.io_in_cap))
    }

    fn execute_save(&mut self, bounded: bool) -> Result<Option<Vec<u8>>> {
        let Some(ref write) = self.write_save else {
            return Ok(None);
        };
        self.cancel.prepare_save_call(&mut self.store, bounded)?;
        let _guard = EpochGuard::enter(&self.engine);
        let len = write.call(&mut self.store, ()).map_err(|e| {
            if bounded
                && e.downcast_ref::<Trap>() == Some(&Trap::Interrupt)
                && !self.cancel.is_cancelled()
            {
                anyhow!("Game save timed out")
            } else {
                wasm_err(e, "Game save failed")
            }
        })? as usize;
        let mem = self.memory.data(&self.store);
        let h = abi::header(mem, self.header)?;
        ensure!(len <= h[21] as usize, "Save output overflow");
        let at = h[20] as usize;
        Ok((len != 0).then(|| mem[at..at + len].to_vec()))
    }

    fn execute_deliver_asset(&mut self, slot: u32, bytes: &[u8]) -> Result<(bool, usize)> {
        if bytes.is_empty() {
            return Ok((false, self.memory.data(&self.store).len()));
        }
        let Some((alloc, load)) = self.alloc_asset.as_ref().zip(self.load_asset.as_ref()) else {
            return Ok((false, self.memory.data(&self.store).len()));
        };
        let len = u32::try_from(bytes.len())?;
        let ptr = run_call(
            &mut self.store,
            &self.engine,
            &self.cancel,
            alloc,
            len,
            "Lazy asset allocation failed",
        )?;
        self.memory
            .write(&mut self.store, ptr as usize, bytes)
            .map_err(|e| anyhow!("Lazy asset memory write failed: {e}"))?;
        let accepted = run_call(
            &mut self.store,
            &self.engine,
            &self.cancel,
            load,
            (slot, ptr, len),
            "Lazy asset loading failed",
        )?;
        Ok((accepted != 0, self.memory.data(&self.store).len()))
    }
}

struct StepRequest {
    input: [u8; 128],
    step_dt: f32,
    inbox: Vec<u8>,
    io_in: Vec<u8>,
    allowed_actions: u32,
    frame: Frame,
}

enum WorkerCmd {
    Step(Box<StepRequest>),
    Save {
        bounded: bool,
    },
    DeliverAsset {
        slot: u32,
        bytes: Vec<u8>,
    },
    #[cfg(test)]
    ReadMemory {
        start: usize,
        len: usize,
    },
    Shutdown,
}

enum WorkerReply {
    Step {
        result: Result<(u32, usize, usize, usize)>,
        frame: Box<Frame>,
    },
    Save(Result<Option<Vec<u8>>>),
    DeliverAsset(Result<(bool, usize)>),
    #[cfg(test)]
    Memory(Vec<u8>),
}

struct SharedState {
    cmd: Option<WorkerCmd>,
    reply: Option<WorkerReply>,
}

struct WorkerChannel {
    state: Mutex<SharedState>,
    cmd_ready: Condvar,
    reply_ready: Condvar,
    cancelled: AtomicBool,
}

enum BusyOp {
    Step { started: Instant },
    Save { started: Instant },
}

pub struct Runtime {
    engine: Engine,
    cancel: CancelToken,
    channel: Arc<WorkerChannel>,
    worker: Option<JoinHandle<()>>,
    pending_io_in: Vec<u8>,
    pointer_lock: u32,
    pending_dt: f32,
    busy: Option<BusyOp>,
    completed_save: Option<Result<Option<Vec<u8>>>>,
    memory_bytes: usize,
    net_in_cap: usize,
    io_in_cap: usize,
}

impl Runtime {
    pub fn new(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
    ) -> Result<Self> {
        Self::with_memory_limit_and_cache(wasm, seed, assets, save, role, DEFAULT_MEMORY_MIB, None)
    }

    pub fn with_memory_limit(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
    ) -> Result<Self> {
        Self::with_memory_limit_and_cache(wasm, seed, assets, save, role, memory_mib, None)
    }

    pub fn with_memory_limit_and_cache(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
        cache_dir: Option<&Path>,
    ) -> Result<Self> {
        Self::with_options(
            wasm,
            seed,
            assets,
            save,
            role,
            memory_mib,
            cache_dir,
            CancelToken::new(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_options(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
        cache_dir: Option<&Path>,
        cancel: CancelToken,
    ) -> Result<Self> {
        Self::with_progress(
            wasm, seed, assets, save, role, memory_mib, cache_dir, cancel, None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn with_progress(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
        cache_dir: Option<&Path>,
        cancel: CancelToken,
        on_stage: Option<&(dyn Fn(&str, f32) + Sync)>,
    ) -> Result<Self> {
        let core = Core::new(
            wasm,
            seed,
            assets,
            save,
            role,
            memory_mib,
            cache_dir,
            cancel.clone(),
            on_stage,
        )?;
        let engine = core.engine.clone();
        let memory_bytes = core.memory.data(&core.store).len();
        let net_in_cap = core.net_in_cap;
        let io_in_cap = core.io_in_cap;
        let channel = Arc::new(WorkerChannel {
            state: Mutex::new(SharedState {
                cmd: None,
                reply: None,
            }),
            cmd_ready: Condvar::new(),
            reply_ready: Condvar::new(),
            cancelled: AtomicBool::new(false),
        });
        let worker_chan = channel.clone();
        let worker = thread::Builder::new()
            .name("iris-sim".into())
            .stack_size(SIM_STACK_BYTES)
            .spawn(move || sim_loop(core, worker_chan))
            .context("Failed to start simulation thread")?;
        Ok(Self {
            engine,
            cancel,
            channel,
            worker: Some(worker),
            pending_io_in: Vec::new(),
            pointer_lock: 0,
            pending_dt: 0.0,
            busy: None,
            completed_save: None,
            memory_bytes,
            net_in_cap,
            io_in_cap,
        })
    }

    pub fn is_stepping(&self) -> bool {
        self.busy.is_some()
    }

    pub fn busy_elapsed(&self) -> Option<Duration> {
        self.busy.as_ref().map(|op| match op {
            BusyOp::Step { started } | BusyOp::Save { started } => started.elapsed(),
        })
    }

    pub fn set_paused(&self, paused: bool) {
        self.cancel.set_paused(paused);
    }

    pub fn cancel(&self) {
        self.cancel.cancel();
    }

    pub fn memory_bytes(&self) -> usize {
        self.memory_bytes
    }

    pub fn io_in_cap(&self) -> usize {
        self.io_in_cap
    }

    pub fn set_io_in(&mut self, slab: Vec<u8>) {
        self.pending_io_in = slab;
    }

    pub fn begin_save(&mut self) -> bool {
        if self.busy.is_some() {
            return false;
        }
        let mut guard = self.channel.state.lock().unwrap();
        guard.cmd = Some(WorkerCmd::Save { bounded: false });
        self.busy = Some(BusyOp::Save {
            started: Instant::now(),
        });
        self.channel.cmd_ready.notify_one();
        true
    }

    pub fn take_completed_save(&mut self) -> Option<Result<Option<Vec<u8>>>> {
        self.completed_save.take()
    }

    pub fn deliver_asset(&mut self, slot: u32, bytes: &[u8]) -> Result<bool> {
        if self.busy.is_some() || bytes.is_empty() {
            return Ok(false);
        }
        let mut guard = self.channel.state.lock().unwrap();
        guard.cmd = Some(WorkerCmd::DeliverAsset {
            slot,
            bytes: bytes.to_vec(),
        });
        self.channel.cmd_ready.notify_one();
        while guard.reply.is_none() {
            if self.worker.as_ref().is_none_or(JoinHandle::is_finished) {
                bail!("Simulation thread stopped unexpectedly");
            }
            let (next, _) = self
                .channel
                .reply_ready
                .wait_timeout(guard, Duration::from_millis(25))
                .unwrap();
            guard = next;
        }
        match guard.reply.take() {
            Some(WorkerReply::DeliverAsset(res)) => {
                let (ok, mem_bytes) = res?;
                self.memory_bytes = mem_bytes;
                Ok(ok)
            }
            _ => bail!("Simulation thread stopped unexpectedly"),
        }
    }

    pub fn step(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
    ) -> Result<Frame> {
        let mut frame = Frame::default();
        self.step_for_into(input, dt, network, QUANTUM, &mut frame)?;
        Ok(frame)
    }

    pub fn step_into(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
        frame: &mut Frame,
    ) -> Result<()> {
        self.step_for_into(input, dt, network, QUANTUM, frame)
    }

    #[cfg(test)]
    fn step_for(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
        quantum: Duration,
    ) -> Result<Frame> {
        let mut frame = Frame::default();
        self.step_for_into(input, dt, network, quantum, &mut frame)?;
        Ok(frame)
    }

    fn step_for_into(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
        quantum: Duration,
        frame: &mut Frame,
    ) -> Result<()> {
        let incoming_dt = if dt.is_finite() {
            dt.clamp(0.0, 100.0)
        } else {
            16.67
        };
        if self.busy.is_none() {
            let allowed_actions = step_action_mask(input);
            let inbox = network(self.net_in_cap);
            ensure!(inbox.len() <= self.net_in_cap, "Network inbox overflow");
            let io_in = std::mem::take(&mut self.pending_io_in);
            let total_dt = incoming_dt + self.pending_dt;
            let step_dt = total_dt.min(100.0);
            self.pending_dt = (total_dt - step_dt).min(100.0);

            let taken_frame = std::mem::take(frame);
            let mut guard = self.channel.state.lock().unwrap();
            guard.cmd = Some(WorkerCmd::Step(Box::new(StepRequest {
                input: *input,
                step_dt,
                inbox,
                io_in,
                allowed_actions,
                frame: taken_frame,
            })));
            self.busy = Some(BusyOp::Step {
                started: Instant::now(),
            });
            self.channel.cmd_ready.notify_one();
            drop(guard);
        } else {
            // Preserve elapsed wall time across yielded frames so slow steps
            // do not run authoritative simulation clocks in slow motion.
            self.pending_dt = (self.pending_dt + incoming_dt).min(200.0);
        }

        let mut guard = self.channel.state.lock().unwrap();
        if guard.reply.is_none() {
            if quantum == Duration::MAX {
                while guard.reply.is_none() {
                    guard = self.channel.reply_ready.wait(guard).unwrap();
                }
            } else if !quantum.is_zero() {
                let deadline = Instant::now() + quantum;
                while guard.reply.is_none() {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    let (g, wait) = self.channel.reply_ready.wait_timeout(guard, rem).unwrap();
                    guard = g;
                    if wait.timed_out() {
                        break;
                    }
                }
            }
        }

        let Some(reply) = guard.reply.take() else {
            // Simulation is still running on the worker thread; hide partial state.
            frame.clear();
            frame.flags = self.pointer_lock;
            return Ok(());
        };
        drop(guard);
        self.busy = None;

        match reply {
            WorkerReply::Step {
                result,
                frame: completed,
            } => {
                *frame = *completed;
                let (flags, mem_bytes, net_cap, io_cap) = result?;
                self.memory_bytes = mem_bytes;
                self.net_in_cap = net_cap;
                self.io_in_cap = io_cap;
                self.pointer_lock = flags & STEP_POINTER_LOCK;
                Ok(())
            }
            WorkerReply::Save(res) => {
                self.completed_save = Some(res);
                frame.clear();
                frame.flags = self.pointer_lock;
                Ok(())
            }
            _ => bail!("Simulation thread returned unexpected reply"),
        }
    }

    pub fn save(&mut self) -> Result<Option<Vec<u8>>> {
        self.save_with_timeout(SAVE_TIMEOUT)
    }

    pub(crate) fn save_with_timeout(&mut self, timeout: Duration) -> Result<Option<Vec<u8>>> {
        if let Some(res) = self.completed_save.take() {
            return res;
        }
        if self.busy.is_some() || self.cancel.is_cancelled() {
            return Ok(None);
        }
        let deadline = Instant::now() + timeout;
        let _deadline_guard = self.cancel.begin_bounded_save(deadline);
        let mut guard = self.channel.state.lock().unwrap();
        guard.cmd = Some(WorkerCmd::Save { bounded: true });
        self.channel.cmd_ready.notify_one();
        while guard.reply.is_none() {
            if self.worker.as_ref().is_none_or(JoinHandle::is_finished) {
                bail!("Simulation thread stopped unexpectedly");
            }
            if Instant::now() >= deadline {
                self.engine.increment_epoch();
            }
            let (next, _) = self
                .channel
                .reply_ready
                .wait_timeout(guard, Duration::from_millis(25))
                .unwrap();
            guard = next;
        }
        match guard.reply.take() {
            Some(WorkerReply::Save(res)) => res,
            _ => bail!("Simulation thread stopped unexpectedly"),
        }
    }

    #[cfg(test)]
    pub(crate) fn read_memory_for_test(&mut self, start: usize, len: usize) -> Vec<u8> {
        let mut guard = self.channel.state.lock().unwrap();
        guard.cmd = Some(WorkerCmd::ReadMemory { start, len });
        self.channel.cmd_ready.notify_one();
        while guard.reply.is_none() {
            guard = self.channel.reply_ready.wait(guard).unwrap();
        }
        match guard.reply.take() {
            Some(WorkerReply::Memory(bytes)) => bytes,
            _ => Vec::new(),
        }
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.channel.cancelled.store(true, Ordering::Release);
        self.cancel.cancel();
        {
            let mut guard = self.channel.state.lock().unwrap();
            if self.busy.is_some() {
                // Interrupt any long-running guest call on this isolated engine immediately.
                let engine = self.engine.clone();
                let chan = self.channel.clone();
                drop(guard);
                let mut spins = 0u32;
                loop {
                    if self.worker.as_ref().is_none_or(JoinHandle::is_finished) {
                        break;
                    }
                    engine.increment_epoch();
                    let g = chan.state.lock().unwrap();
                    if g.reply.is_some() {
                        break;
                    }
                    drop(g);
                    if spins < 64 {
                        spins += 1;
                        thread::yield_now();
                    } else {
                        thread::sleep(Duration::from_millis(1));
                    }
                }
                guard = self.channel.state.lock().unwrap();
                guard.reply = None;
                self.busy = None;
            }
            guard.cmd = Some(WorkerCmd::Shutdown);
            self.channel.cmd_ready.notify_one();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(target_os = "macos")]
fn boost_sim_thread_qos() {
    // Request User-Interactive QoS so Apple Silicon schedules the simulation thread
    // on Performance cores rather than Efficiency cores.
    unsafe extern "C" {
        fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
    }
    const QOS_CLASS_USER_INTERACTIVE: u32 = 0x21;
    unsafe {
        let _ = pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    }
}

#[cfg(target_os = "windows")]
fn boost_sim_thread_qos() {
    use std::ffi::c_void;
    const THREAD_PRIORITY_ABOVE_NORMAL: i32 = 1;
    const THREAD_POWER_THROTTLING: u32 = 3;
    const THREAD_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const THREAD_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;

    #[repr(C)]
    struct ThreadPowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentThread() -> *mut c_void;
        fn SetThreadPriority(h_thread: *mut c_void, n_priority: i32) -> i32;
        fn SetThreadInformation(
            h_thread: *mut c_void,
            thread_information_class: u32,
            thread_information: *const c_void,
            thread_information_size: u32,
        ) -> i32;
    }

    // Keep the simulation thread off Windows 11 EcoQoS throttling and prioritized
    // above background OS work, matching macOS User-Interactive QoS.
    unsafe {
        let thread = GetCurrentThread();
        let _ = SetThreadPriority(thread, THREAD_PRIORITY_ABOVE_NORMAL);
        let state = ThreadPowerThrottlingState {
            version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
            control_mask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            state_mask: 0,
        };
        let _ = SetThreadInformation(
            thread,
            THREAD_POWER_THROTTLING,
            (&raw const state).cast(),
            std::mem::size_of::<ThreadPowerThrottlingState>() as u32,
        );
    }
}

#[cfg(target_os = "android")]
fn boost_sim_thread_qos() {
    // Mirror Android THREAD_PRIORITY_DISPLAY (-4) so EAS schedules iris-sim
    // on mid/prime cores instead of background efficiency cores.
    unsafe extern "C" {
        fn setpriority(which: i32, who: u32, prio: i32) -> i32;
    }
    const PRIO_PROCESS: i32 = 0;
    unsafe {
        let _ = setpriority(PRIO_PROCESS, 0, -4);
    }
}

fn sim_loop(mut core: Core, channel: Arc<WorkerChannel>) {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "android"))]
    boost_sim_thread_qos();
    loop {
        let cmd = {
            let mut guard = channel.state.lock().unwrap();
            while guard.cmd.is_none() {
                guard = channel.cmd_ready.wait(guard).unwrap();
            }
            guard.cmd.take().unwrap()
        };
        let reply = match cmd {
            WorkerCmd::Step(req) => {
                let StepRequest {
                    input,
                    step_dt,
                    inbox,
                    io_in,
                    allowed_actions,
                    mut frame,
                } = *req;
                let result =
                    core.execute_step(&input, step_dt, &inbox, &io_in, allowed_actions, &mut frame);
                WorkerReply::Step {
                    result,
                    frame: Box::new(frame),
                }
            }
            WorkerCmd::Save { bounded } => WorkerReply::Save(core.execute_save(bounded)),
            WorkerCmd::DeliverAsset { slot, bytes } => {
                WorkerReply::DeliverAsset(core.execute_deliver_asset(slot, &bytes))
            }
            #[cfg(test)]
            WorkerCmd::ReadMemory { start, len } => {
                let mem = core.memory.data(&core.store);
                let end = start.saturating_add(len).min(mem.len());
                WorkerReply::Memory(if start <= end {
                    mem[start..end].to_vec()
                } else {
                    Vec::new()
                })
            }
            WorkerCmd::Shutdown => break,
        };
        let mut guard = channel.state.lock().unwrap();
        guard.reply = Some(reply);
        channel.reply_ready.notify_one();
        if channel.cancelled.load(Ordering::Acquire) {
            // Wait for explicit Shutdown command so Drop never hangs.
            continue;
        }
    }
}
