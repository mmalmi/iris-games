//! Native wasm-v1 player. Each game gets a fresh interpreter, no imports, and
//! no WASI. All guest calls, including save and asset callbacks, consume fuel.
mod abi;
pub mod lighting;
pub(crate) mod policy;
#[cfg(test)]
pub(crate) mod tests;

use crate::frame::Frame;
use anyhow::{Context, Result, bail, ensure};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use wasmi::{
    Config, Engine, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
    TypedResumableCall, TypedResumableCallOutOfFuel, WasmParams,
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

// A level transition may take longer than one refresh. Yield between slices
// and charge all resumptions to the same step. No extra credit while paused.
const SLICE: u64 = 16_000_000;
const BURST: Duration = Duration::from_secs(4);
const PER_FRAME: Duration = Duration::from_millis(50);

const STEP_POINTER_LOCK: u32 = 1 << 1;
const STEP_OPEN_MULTIPLAYER: u32 = 1 << 3;
const STEP_QUIT: u32 = 1 << 4;
const INPUT_MULTIPLAYER_MENU: u32 = 1 << 4;
const INPUT_QUIT: u32 = 1 << 5;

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

// Games can unpack data in load_asset or defer the work to init. Charge
// both against one startup budget, independent of how a game splits its files.
const BASE_FUEL: u64 = 500_000_000;
// Restoring a small seed can regenerate a whole world. This allowance is
// independent of unused pack fuel and shares the original startup deadline.
const RESTORE_FUEL: u64 = 2_000_000_000;
const MAX_PACK_FUEL: u64 = 16_000_000_000;
const STARTUP_TIME: Duration = Duration::from_secs(10);

fn pack_fuel(bytes: u64) -> u64 {
    bytes.saturating_mul(1400).min(MAX_PACK_FUEL)
}

fn metered_call<P: WasmParams>(
    store: &mut Store<StoreLimits>,
    function: &TypedFunc<P, u32>,
    args: P,
    fuel: &mut u64,
    deadline: Instant,
) -> Result<u32> {
    let mut slice = SLICE.min(*fuel);
    store.set_fuel(slice)?;
    let mut call = function.call_resumable(&mut *store, args)?;
    loop {
        *fuel -= slice;
        match call {
            TypedResumableCall::Finished(result) => {
                *fuel += store.get_fuel()?;
                ensure!(Instant::now() <= deadline, "Game exceeded CPU time budget");
                return Ok(result);
            }
            TypedResumableCall::HostTrap(_) => bail!("Unexpected game host call"),
            TypedResumableCall::OutOfFuel(pending) => {
                ensure!(
                    *fuel > 0 && Instant::now() < deadline,
                    "Game exhausted execution fuel"
                );
                slice = SLICE.min(*fuel);
                store.set_fuel(slice)?;
                call = pending.resume(&mut *store)?;
            }
        }
    }
}

pub struct Runtime {
    store: Store<StoreLimits>,
    memory: Memory,
    header: usize,
    step: TypedFunc<f32, u32>,
    write_save: Option<TypedFunc<(), u32>>,
    alloc_asset: Option<TypedFunc<u32, u32>>,
    load_asset: Option<TypedFunc<(u32, u32, u32), u32>>,
    pending_io_in: Vec<u8>,
    credit: Duration,
    frame_fuel: u64,
    pointer_lock: u32,
    pending_dt: f32,
    paused: Option<(TypedResumableCallOutOfFuel<u32>, u64, u32)>,
}

impl Runtime {
    pub fn new(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
    ) -> Result<Self> {
        Self::with_memory_limit(wasm, seed, assets, save, role, DEFAULT_MEMORY_MIB)
    }

    pub fn with_memory_limit(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, &[u8])],
        save: Option<&[u8]>,
        role: u32,
        memory_mib: u16,
    ) -> Result<Self> {
        policy::check(wasm, memory_mib)?;
        let mut config = Config::default();
        config
            .consume_fuel(true)
            .wasm_multi_value(false)
            .wasm_multi_memory(false)
            // LLVM emits padded table index 0 for call_indirect, which uses
            // this decoder. The policy rejects actual reference instructions.
            .wasm_reference_types(true)
            .wasm_simd(true)
            .wasm_relaxed_simd(false)
            .wasm_tail_call(false)
            .wasm_extended_const(false);
        let engine = Engine::new(&config);
        let module = Module::new(&engine, wasm)?;
        let limits = StoreLimitsBuilder::new()
            .memories(1)
            .memory_size(usize::from(memory_mib) * 1024 * 1024)
            .build();
        let mut store = Store::new(&engine, limits);
        store.limiter(|limits| limits);
        store.set_fuel(BASE_FUEL)?;
        let instance = Instance::new(&mut store, &module, &[])?;
        let memory = instance
            .get_memory(&store, "memory")
            .context("Missing game memory")?;
        let init = instance.get_typed_func::<(u32, u32), u32>(&store, "init")?;
        let step = instance.get_typed_func::<f32, u32>(&store, "step")?;
        let optional = |name| instance.get_export(&store, name).map(|_| name);
        let write_save = optional("write_save")
            .map(|name| instance.get_typed_func::<(), u32>(&store, name))
            .transpose()?;
        let load_save = optional("load_save")
            .map(|name| instance.get_typed_func::<u32, u32>(&store, name))
            .transpose()?;
        let alloc = optional("alloc_asset")
            .map(|name| instance.get_typed_func::<u32, u32>(&store, name))
            .transpose()?;
        let load = optional("load_asset")
            .map(|name| instance.get_typed_func::<(u32, u32, u32), u32>(&store, name))
            .transpose()?;
        let deadline = Instant::now() + STARTUP_TIME;
        let bytes = assets.iter().map(|(_, data)| data.len() as u64).sum();
        let pack_budget = pack_fuel(bytes);
        let mut fuel = store.get_fuel()? + pack_budget;
        if !assets.is_empty() {
            let (alloc, load) = alloc.zip(load).context("Missing binary asset exports")?;
            for (slot, bytes) in assets {
                let len = u32::try_from(bytes.len())?;
                let ptr = metered_call(&mut store, &alloc, len, &mut fuel, deadline)
                    .context("Game asset allocation failed")?;
                memory.write(&mut store, ptr as usize, bytes)?;
                let accepted =
                    metered_call(&mut store, &load, (*slot, ptr, len), &mut fuel, deadline)
                        .context("Game asset loading failed")?;
                ensure!(accepted != 0, "Game rejected binary asset");
            }
        }
        let header = metered_call(&mut store, &init, (seed, role), &mut fuel, deadline)
            .context("Game initialization failed")? as usize;
        // Never grant unused pack fuel to save loading or subsequent steps.
        store.set_fuel(fuel.min(BASE_FUEL))?;
        let h = abi::header(memory.data(&store), header)?;
        if let (Some(load), Some(data)) = (load_save, save.filter(|s| !s.is_empty())) {
            ensure!(data.len() <= h[21] as usize, "Save exceeds game capacity");
            memory.write(&mut store, h[20] as usize, data)?;
            let mut remaining = RESTORE_FUEL;
            let accepted = metered_call(
                &mut store,
                &load,
                data.len() as u32,
                &mut remaining,
                deadline,
            )
            .context("Game save restoration failed")?;
            ensure!(accepted != 0, "Game rejected save");
        }
        Ok(Self {
            store,
            memory,
            header,
            step,
            write_save,
            alloc_asset: alloc,
            load_asset: load,
            pending_io_in: Vec::new(),
            credit: BURST,
            frame_fuel: (SLICE * 64 + pack_budget / 2).min(SLICE * 512),
            pointer_lock: 0,
            pending_dt: 0.0,
            paused: None,
        })
    }

    pub fn is_stepping(&self) -> bool {
        self.paused.is_some()
    }

    pub fn memory_bytes(&self) -> usize {
        self.memory.data(&self.store).len()
    }

    pub fn io_in_cap(&self) -> usize {
        let mem = self.memory.data(&self.store);
        abi::header(mem, self.header).map_or(0, |h| h[26] as usize)
    }

    pub fn set_io_in(&mut self, slab: Vec<u8>) {
        self.pending_io_in = slab;
    }

    pub fn deliver_asset(&mut self, slot: u32, bytes: &[u8]) -> Result<bool> {
        if self.is_stepping() || bytes.is_empty() {
            return Ok(false);
        }
        let Some((alloc, load)) = self.alloc_asset.zip(self.load_asset) else {
            return Ok(false);
        };
        let len = u32::try_from(bytes.len())?;
        let mut fuel = pack_fuel(bytes.len() as u64).max(BASE_FUEL);
        let deadline = Instant::now() + STARTUP_TIME;
        let ptr = metered_call(&mut self.store, &alloc, len, &mut fuel, deadline)
            .context("Lazy asset allocation failed")?;
        self.memory.write(&mut self.store, ptr as usize, bytes)?;
        let accepted = metered_call(&mut self.store, &load, (slot, ptr, len), &mut fuel, deadline)
            .context("Lazy asset loading failed")?;
        Ok(accepted != 0)
    }

    pub fn step(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
    ) -> Result<Frame> {
        let mut frame = Frame::default();
        self.step_for_into(input, dt, network, PER_FRAME, &mut frame)?;
        Ok(frame)
    }

    pub fn step_into(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
        frame: &mut Frame,
    ) -> Result<()> {
        self.step_for_into(input, dt, network, PER_FRAME, frame)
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
        let start = Instant::now();
        let incoming_dt = if dt.is_finite() {
            dt.clamp(0.0, 100.0)
        } else {
            16.67
        };
        let (mut call, mut fuel, allowed_actions) =
            if let Some((pending, fuel, allowed_actions)) = self.paused.take() {
                // Preserve elapsed wall time across yielded slices so slow frames
                // do not run authoritative simulation clocks in slow motion.
                self.pending_dt = (self.pending_dt + incoming_dt).min(200.0);
                self.store.set_fuel(SLICE.min(fuel))?;
                (pending.resume(&mut self.store)?, fuel, allowed_actions)
            } else {
                let allowed_actions = step_action_mask(input);
                let mem = self.memory.data_mut(&mut self.store);
                let h = abi::header(mem, self.header)?;
                let at = h[2] as usize;
                mem[at..at + 128].copy_from_slice(input);
                // Only stamp a fresh step. A yielded guest must keep its original input.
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
                let inbox = network(h[15] as usize);
                ensure!(inbox.len() <= h[15] as usize, "Network inbox overflow");
                if !inbox.is_empty() {
                    let start = h[14] as usize;
                    mem[start..start + inbox.len()].copy_from_slice(&inbox);
                }
                mem[self.header + 64..self.header + 68]
                    .copy_from_slice(&(inbox.len() as u32).to_le_bytes());
                let io_in_cap = h[26] as usize;
                let io_in = std::mem::take(&mut self.pending_io_in);
                let io_len = if io_in_cap > 0 && io_in.len() <= io_in_cap {
                    if !io_in.is_empty() {
                        let start = h[25] as usize;
                        mem[start..start + io_in.len()].copy_from_slice(&io_in);
                    }
                    io_in.len()
                } else {
                    0
                };
                mem[self.header + 108..self.header + 112]
                    .copy_from_slice(&(io_len as u32).to_le_bytes());
                // Clear output counts before each guest call.
                for offset in [20, 28, 36, 44, 52, 76, 92, 120] {
                    mem[self.header + offset..self.header + offset + 4].fill(0);
                }
                self.credit = (self.credit + PER_FRAME).min(BURST);
                let total_dt = incoming_dt + self.pending_dt;
                let step_dt = total_dt.min(100.0);
                self.pending_dt = (total_dt - step_dt).min(100.0);
                self.store.set_fuel(SLICE)?;
                (
                    self.step
                        .call_resumable(&mut self.store, step_dt)
                        .context("Game step failed")?,
                    self.frame_fuel,
                    allowed_actions,
                )
            };
        let mut flags = loop {
            let elapsed = start.elapsed();
            match call {
                TypedResumableCall::Finished(flags) => {
                    self.credit = self
                        .credit
                        .checked_sub(elapsed)
                        .context("Game exceeded CPU time budget")?;
                    break flags;
                }
                TypedResumableCall::HostTrap(_) => bail!("Unexpected game host call"),
                TypedResumableCall::OutOfFuel(pending) => {
                    fuel = fuel.saturating_sub(SLICE);
                    ensure!(
                        fuel > 0 && elapsed < self.credit,
                        "Game exhausted execution fuel"
                    );
                    if elapsed >= quantum {
                        self.credit -= elapsed;
                        self.paused = Some((pending, fuel, allowed_actions));
                        // Memory is mid-update. Do not expose partial commands or consume more input.
                        frame.clear();
                        // Keep the last completed pointer request across slices, never one-shot actions.
                        frame.flags = self.pointer_lock;
                        return Ok(());
                    }
                    self.store.set_fuel(SLICE.min(fuel))?;
                    call = pending.resume(&mut self.store)?;
                }
            }
        };
        // Check the host's original input packet, never the guest's writable copy.
        flags &= !(STEP_OPEN_MULTIPLAYER | STEP_QUIT) | allowed_actions;
        // Guest memory can grow or completely change during any call.
        abi::decode_into(self.memory.data(&self.store), self.header, flags, frame)?;
        self.pointer_lock = flags & STEP_POINTER_LOCK;
        Ok(())
    }

    pub fn save(&mut self) -> Result<Option<Vec<u8>>> {
        if self.is_stepping() {
            return Ok(None);
        }
        let Some(write) = self.write_save else {
            return Ok(None);
        };
        self.store.set_fuel(100_000_000)?;
        let len = write.call(&mut self.store, ())? as usize;
        let mem = self.memory.data(&self.store);
        let h = abi::header(mem, self.header)?;
        ensure!(len <= h[21] as usize, "Save output overflow");
        let at = h[20] as usize;
        Ok((len != 0).then(|| mem[at..at + len].to_vec()))
    }
}
