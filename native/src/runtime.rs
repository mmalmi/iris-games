//! Native wasm-v1 player. Each game gets a fresh interpreter, no imports, and
//! no WASI. All guest calls, including save and asset callbacks, consume fuel.
mod abi;
pub(crate) mod policy;
#[cfg(test)]
pub(crate) mod tests;

use crate::frame::Frame;
use anyhow::{Context, Result, bail, ensure};
use std::time::{Duration, Instant};
use wasmi::{
    Config, Engine, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
    TypedResumableCall, WasmParams,
};

pub(crate) const DEFAULT_MEMORY_MIB: u16 = 128;

pub(crate) fn check_memory_mib(mib: u16) -> Result<()> {
    ensure!((1..=256).contains(&mib), "Expected memoryMiB from 1 to 256");
    Ok(())
}

// A single world-generation frame can take hundreds of millions of Wasmi
// fuel units. Meter in slices so a slow instruction mix cannot monopolize
// that entire allowance. Allow the interpreter up to 50 ms a frame
// with a 500 ms burst for world generation and loading assets.
const SLICE: u64 = 16_000_000;
const BURST: Duration = Duration::from_millis(500);
const PER_FRAME: Duration = Duration::from_millis(50);

// A compressed pack can require more work than a normal initialization.
// Only load_asset earns this allowance. All packs share one ceiling and deadline.
const ASSET_FUEL: u64 = 6_000_000_000;
const ASSET_TIME: Duration = Duration::from_secs(4);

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
    credit: Duration,
}

impl Runtime {
    pub fn new(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, Vec<u8>)],
        save: Option<&[u8]>,
        role: u32,
    ) -> Result<Self> {
        Self::with_memory_limit(wasm, seed, assets, save, role, DEFAULT_MEMORY_MIB)
    }

    pub fn with_memory_limit(
        wasm: &[u8],
        seed: u32,
        assets: &[(u32, Vec<u8>)],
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
        store.set_fuel(500_000_000)?;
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
        if !assets.is_empty() {
            let (alloc, load) = alloc.zip(load).context("Missing binary asset exports")?;
            let deadline = Instant::now() + ASSET_TIME;
            let mut remaining = ASSET_FUEL;
            for (slot, bytes) in assets {
                ensure!(Instant::now() < deadline, "Asset loading timed out");
                let len = u32::try_from(bytes.len())?;
                let ptr = alloc
                    .call(&mut store, len)
                    .context("Game asset allocation failed")?;
                memory.write(&mut store, ptr as usize, bytes)?;
                let base = store.get_fuel()?;
                let extra = (u64::from(len) * 320).min(remaining);
                let mut fuel = base + extra;
                let accepted =
                    metered_call(&mut store, &load, (*slot, ptr, len), &mut fuel, deadline)
                        .context("Game asset loading failed")?;
                ensure!(accepted != 0, "Game rejected binary asset");
                // Unspent asset fuel must never transfer to init, saves or other calls.
                remaining -= (base + extra - fuel).min(extra);
                store.set_fuel(base.min(fuel))?;
            }
        }
        let header = init
            .call(&mut store, (seed, role))
            .context("Game initialization failed")? as usize;
        let h = abi::header(memory.data(&store), header)?;
        if let (Some(load), Some(data)) = (load_save, save.filter(|s| !s.is_empty())) {
            ensure!(data.len() <= h[21] as usize, "Save exceeds game capacity");
            memory.write(&mut store, h[20] as usize, data)?;
            ensure!(
                load.call(&mut store, data.len() as u32)? != 0,
                "Game rejected save"
            );
        }
        Ok(Self {
            store,
            memory,
            header,
            step,
            write_save,
            credit: BURST,
        })
    }

    pub fn step(
        &mut self,
        input: &[u8; 128],
        dt: f32,
        network: impl FnOnce(usize) -> Vec<u8>,
    ) -> Result<Frame> {
        let mem = self.memory.data_mut(&mut self.store);
        let h = abi::header(mem, self.header)?;
        let at = h[2] as usize;
        mem[at..at + 128].copy_from_slice(input);
        let inbox = network(h[15] as usize);
        ensure!(inbox.len() <= h[15] as usize, "Network inbox overflow");
        if !inbox.is_empty() {
            let start = h[14] as usize;
            mem[start..start + inbox.len()].copy_from_slice(&inbox);
        }
        mem[self.header + 64..self.header + 68]
            .copy_from_slice(&(inbox.len() as u32).to_le_bytes());
        // Clear output counts before each guest call.
        for offset in [20, 28, 36, 44, 52, 76, 92] {
            mem[self.header + offset..self.header + offset + 4].fill(0);
        }
        self.credit = (self.credit + PER_FRAME).min(BURST);
        let dt = if dt.is_finite() {
            dt.clamp(0.0, 100.0)
        } else {
            16.67
        };
        let start = Instant::now();
        let mut fuel = SLICE * 64;
        let flags = metered_call(
            &mut self.store,
            &self.step,
            dt,
            &mut fuel,
            start + self.credit,
        )
        .context("Game step failed")?;
        self.credit = self
            .credit
            .checked_sub(start.elapsed())
            .context("Game exceeded CPU time budget")?;
        // Guest memory can grow or completely change during any call.
        abi::decode(self.memory.data(&self.store), self.header, flags)
    }

    pub fn save(&mut self) -> Result<Option<Vec<u8>>> {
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
