import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Clean checkouts have no compiled physics or game assets. Build tiny modules
// directly with the project's existing Rust toolchain, avoiding a Cargo build.
export function compile(source: string): Uint8Array<ArrayBuffer> {
  const dir = mkdtempSync(join(tmpdir(), 'iris-worlds-wasm-'))
  const file = join(dir, 'fixture.wasm')
  try {
    execFileSync(
      'rustc',
      [
        '--target',
        'wasm32-unknown-unknown',
        '--edition=2024',
        '--crate-type=cdylib',
        '-Cpanic=abort',
        '-Copt-level=z',
        '-Cstrip=symbols',
        '-Clink-arg=--max-memory=4194304',
        '-o',
        file,
        '-',
      ],
      {
        input: `#![no_std]
        #[panic_handler] fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }
        ${source}
      `,
      },
    )
    return new Uint8Array(readFileSync(file))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function mockPhysics() {
  // 9.81 is ordinary play. Other integer gravity settings select independent
  // error paths in the controller tests, without modifying production Wasm.
  return compile(`
static mut P:[f64;75] = [0.;75];
static mut NEXT:usize = 0;
static mut MODE:i32 = 0;
static mut HIT:i32 = 0;
#[unsafe(no_mangle)] pub extern "C" fn reset(r:f64,x:f64,y:f64,z:f64,g:f64) {
  unsafe {
    MODE=g as i32; NEXT=0; HIT=0;
    P[0]=x*(r+0.45); P[1]=y*(r+0.45); P[2]=z*(r+0.45);
  }
}
#[unsafe(no_mangle)] pub extern "C" fn positions()->usize {
  let ptr=(&raw const P) as usize;
  unsafe { match MODE { 2=>ptr+1, 3=>usize::MAX, 4=>core::arch::wasm32::memory_size(0)*65536-8, _=>ptr } }
}
#[unsafe(no_mangle)] pub extern "C" fn step(dt:f64,x:f64,y:f64,z:f64,jump:i32)->i32 {
  unsafe {
    P[0]+=dt*x; P[1]+=dt*y; P[2]+=dt*z; HIT=jump;
    match MODE {
      5=>P[0]=f64::NAN, 6=>return 2, 7=>HIT=-1, 10=>P[0]+=3., 11=>P[1]+=80.,
      12=>{core::arch::wasm32::memory_grow(0,1);}, 13=>core::arch::wasm32::unreachable(), _=>()
    }
    1-jump
  }
}
#[unsafe(no_mangle)] pub extern "C" fn struck()->i32 {unsafe{HIT}}
#[unsafe(no_mangle)] pub extern "C" fn toss(x:f64,y:f64,z:f64,_:f64,_:f64,_:f64,_:f64)->usize {
  unsafe {
    let n=NEXT; NEXT=(n+1)%24;
    P[3*n+3]=x; P[3*n+4]=y; P[3*n+5]=z;
    if MODE==8 {24} else {n}
  }
}
#[unsafe(no_mangle)] pub extern "C" fn clear_obstacles(){}
#[unsafe(no_mangle)] pub extern "C" fn obstacle(_:f64,_:f64,_:f64,_:f64){}
#[unsafe(no_mangle)] pub extern "C" fn box_obstacle(_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64){}
#[unsafe(no_mangle)] pub extern "C" fn trunk(_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64){}
#[unsafe(no_mangle)] pub extern "C" fn rotor(_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64,_:f64){}
`)
}
