// Zero-import wasm-v1 test module exercising:
// - Package-scoped lazy read (IO_OP_PKG_READ, slot 1, offset 0, len 4) automatically on step 1
// - Extra storage write (IO_OP_STORAGE_WRITE, 256 bytes) when KeyW (keys_pressed_lo bit 0) is pressed
// - Mirrors last received io_in status + payload len into HUD text (no external imports)
// - Shared file upload (IO_OP_UPLOAD_FILE) when KeyU is pressed
// - With `sharedFile`: read at its offset (IO_OP_STORAGE_READ) when KeyR is pressed, and ask to store data, which shows
//   a permission prompt, once the right bytes have arrived
export function buildIoTestWasm(sharedFile?: {
  hash: Uint8Array
  key: Uint8Array
  offset: number
  expected: Uint8Array
}): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const uleb = (n: number) => {
    const out: number[] = []
    do {
      let b = n & 0x7f
      n >>>= 7
      if (n !== 0) b |= 0x80
      out.push(b)
    } while (n !== 0)
    return out
  }
  const sleb = (n: number) => {
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)
      if (!done) b |= 0x80
      out.push(b)
      if (done) break
    }
    return out
  }
  const section = (id: number, body: number[]) => bytes.push(id, ...uleb(body.length), ...body)
  const str = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))]
  const i32Const = (v: number) => [0x41, ...sleb(v)]
  const i32Load = (offset: number) => [0x28, 2, ...uleb(offset)]
  const i32Store = (offset: number) => [0x36, 2, ...uleb(offset)]

  const word = (from: Uint8Array, at: number) => new DataView(from.buffer, from.byteOffset).getInt32(at, true)
  // If KeyR pressed (mem[280] & 1024): append IO_OP_STORAGE_READ (hash, key, offset, 64 bytes)
  const readSharedFile = (file: NonNullable<typeof sharedFile>) => {
    const len = file.hash.length + file.key.length + 8
    const payload = new Uint8Array((len + 3) & ~3)
    payload.set(file.hash)
    payload.set(file.key, file.hash.length)
    new DataView(payload.buffer).setUint32(len - 8, file.offset, true)
    new DataView(payload.buffer).setUint32(len - 4, 64, true)
    return [
      ...i32Const(280), ...i32Load(0), ...i32Const(1024), 0x71,
      0x04, 0x40,
        0x20, 2, ...i32Const(6), ...i32Store(0), // reqId = 6
        0x20, 2, ...i32Const(3), ...i32Store(4), // op = 3 (IO_OP_STORAGE_READ), flags = 0
        0x20, 2, ...i32Const(len), ...i32Store(8),
        ...Array.from({ length: payload.length / 4 }, (_, i) => [
          0x20, 2, ...i32Const(word(payload, i * 4)), ...i32Store(12 + i * 4),
        ]).flat(),
        0x20, 2, ...i32Const(12 + payload.length), 0x6a, 0x21, 2,
      0x0b,
      // The first answer to reqId 6 with status 0 and the right first bytes: append IO_OP_STORAGE_WRITE (4 bytes)
      ...i32Const(2048), ...i32Load(0), ...i32Const(6), 0x46,
      ...i32Const(2052), ...i32Load(0), ...i32Const(0xffff), 0x71, 0x45, 0x71,
      ...i32Const(2060), ...i32Load(0), ...i32Const(word(file.expected, 0)), 0x46, 0x71,
      ...i32Const(16008), ...i32Load(0), 0x45, 0x71,
      0x04, 0x40,
        ...i32Const(16008), ...i32Const(1), ...i32Store(0),
        0x20, 2, ...i32Const(7), ...i32Store(0), // reqId = 7
        0x20, 2, ...i32Const(4), ...i32Store(4), // op = 4 (IO_OP_STORAGE_WRITE)
        0x20, 2, ...i32Const(4), ...i32Store(8), // len = 4
        0x20, 2, ...i32Const(16), 0x6a, 0x21, 2,
      0x0b,
    ]
  }

  // Types: 0 = (i32, i32) -> i32; 1 = (f32) -> i32
  section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7d, 1, 0x7f])
  section(3, [2, 0, 1])
  section(5, [1, 1, 2, 4])
  section(7, [3, ...str('memory'), 2, 0, ...str('init'), 0, 0, ...str('step'), 0, 1])

  // init: AbiHeader at 64, input at 256, scene at 512, hud at 1024, io_in at 2048 (cap 1024), io_out at 4096 (cap 1024)
  const initCode: number[] = [
    0,
    ...i32Const(64), ...i32Const(0x5741534d), ...i32Store(0),
    ...i32Const(64), ...i32Const(1), ...i32Store(4),
    ...i32Const(64), ...i32Const(256), ...i32Store(8),
    ...i32Const(64), ...i32Const(512), ...i32Store(12),
    ...i32Const(64), ...i32Const(1024), ...i32Store(40),
    ...i32Const(64), ...i32Const(2048), ...i32Store(100),
    ...i32Const(64), ...i32Const(1024), ...i32Store(104),
    ...i32Const(64), ...i32Const(4096), ...i32Store(112),
    ...i32Const(64), ...i32Const(1024), ...i32Store(116),
    // scene sky gradient
    ...i32Const(512), ...i32Const(2), ...i32Store(76),
    ...i32Const(512), ...i32Const(0xff884422 | 0), ...i32Store(100),
    ...i32Const(512), ...i32Const(0xffccaa88 | 0), ...i32Store(104),
    ...i32Const(64),
    0x0b,
  ]

  // step(dt):
  // - local 1 = frame counter (stored at 16000)
  // - On frame 1: emit IO_OP_PKG_READ (reqId=1, op=2, slot=1, offset=0, len=4)
  // - When KeyW pressed (input.keysPressedLo at 256+24=280 bit 0): emit IO_OP_STORAGE_WRITE (reqId=2, op=4, len=256)
  // - Always emit a small HUD rect reflecting whether lazy read succeeded (green if mem[16004]==1 else gray)
  const stepCode: number[] = [
    1, 2, 0x7f, // 2 i32 locals: local 1 = $n, local 2 = $ioPtr (initialized to 4096)
    ...i32Const(4096), 0x21, 2,
    // $n = ++mem[16000]
    ...i32Const(16000),
    ...i32Const(16000), ...i32Load(0), ...i32Const(1), 0x6a,
    0x22, 1, // local.tee 1
    ...i32Store(0),
    // If io_in_len (mem[64+108=172]) >= 12 and reqId (mem[2048]) == 1 and status (mem[2052]&0xffff) == 0 -> mem[16004] = 1
    ...i32Const(172), ...i32Load(0), ...i32Const(12), 0x4f, // >= 12
    0x04, 0x40,
      ...i32Const(2048), ...i32Load(0), ...i32Const(1), 0x46, // reqId == 1
      0x04, 0x40,
        ...i32Const(2052), ...i32Load(0), ...i32Const(0xffff), 0x71, 0x45, // status == 0
        0x04, 0x40,
          ...i32Const(16004), ...i32Const(1), ...i32Store(0),
        0x0b,
      0x0b,
    0x0b,
    // On frame 1: request package-scoped lazy read for slot 1 (first lazyAsset when assets=[])
    0x20, 1, ...i32Const(1), 0x46,
    0x04, 0x40,
      0x20, 2, ...i32Const(1), ...i32Store(0), // reqId = 1
      0x20, 2, ...i32Const(2), ...i32Store(4), // op = 2 (IO_OP_PKG_READ), flags = 0
      0x20, 2, ...i32Const(12), ...i32Store(8), // len = 12
      0x20, 2, ...i32Const(1), ...i32Store(12), // slot = 1
      0x20, 2, ...i32Const(0), ...i32Store(16), // offset = 0
      0x20, 2, ...i32Const(4), ...i32Store(20), // readLen = 4
      0x20, 2, ...i32Const(24), 0x6a, 0x21, 2,
    0x0b,
    // On frame 2: emit IO_OP_STORAGE_READ (reqId=4, op=3, len=72) to verify external storage reads do not prompt.
    0x20, 1, ...i32Const(2), 0x46,
    0x04, 0x40,
      0x20, 2, ...i32Const(4), ...i32Store(0), // reqId = 4
      0x20, 2, ...i32Const(3), ...i32Store(4), // op = 3 (IO_OP_STORAGE_READ), flags = 0
      0x20, 2, ...i32Const(72), ...i32Store(8), // len = 72
      0x20, 2, ...i32Const(0x12345678), ...i32Store(12), // hash[0..4]
      0x20, 2, ...i32Const(0), ...i32Store(76), // offset = 0
      0x20, 2, ...i32Const(4), ...i32Store(80), // readLen = 4
      0x20, 2, ...i32Const(84), 0x6a, 0x21, 2,
    0x0b,
    // If KeyW pressed (mem[280] & 1): append IO_OP_STORAGE_WRITE (256 bytes)
    ...i32Const(280), ...i32Load(0), ...i32Const(1), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(2), ...i32Store(0), // reqId = 2
      0x20, 2, ...i32Const(4), ...i32Store(4), // op = 4 (IO_OP_STORAGE_WRITE)
      0x20, 2, ...i32Const(256), ...i32Store(8), // len = 256
      // Always the same bytes, or a press on the first frames would save what those left here as a second block.
      0x20, 2, ...i32Const(12), 0x6a, ...i32Const(0x44), ...i32Const(256), 0xfc, 0x0b, 0x00, // memory.fill
      0x20, 2, ...i32Const(268), 0x6a, 0x21, 2,
    0x0b,
    // If KeyG pressed (mem[280] & 4096): append IO_OP_SOCIAL_GRAPH (page offset 0)
    ...i32Const(280), ...i32Load(0), ...i32Const(4096), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(3), ...i32Store(0), // reqId = 3
      0x20, 2, ...i32Const(9), ...i32Store(4), // op = 9 (IO_OP_SOCIAL_GRAPH)
      0x20, 2, ...i32Const(4), ...i32Store(8), // len = 4
      0x20, 2, ...i32Const(0), ...i32Store(12), // offset = 0
      0x20, 2, ...i32Const(16), 0x6a, 0x21, 2,
    0x0b,
    // If KeyU pressed (keysPressedHi, mem[284] & 512): append IO_OP_UPLOAD_FILE (any file, default limit)
    ...i32Const(284), ...i32Load(0), ...i32Const(512), 0x71,
    0x04, 0x40,
      0x20, 2, ...i32Const(5), ...i32Store(0), // reqId = 5
      0x20, 2, ...i32Const(12), ...i32Store(4), // op = 12 (IO_OP_UPLOAD_FILE), flags = 0
      0x20, 2, ...i32Const(0), ...i32Store(8), // len = 0
      0x20, 2, ...i32Const(12), 0x6a, 0x21, 2,
    0x0b,
    ...(sharedFile ? readSharedFile(sharedFile) : []),
    // header.io_out_len = $ioPtr - 4096
    ...i32Const(64), 0x20, 2, ...i32Const(4096), 0x6b, ...i32Store(120),
    ...i32Const(1), // STEP_RENDER
    0x0b,
  ]

  section(10, [2, ...uleb(initCode.length), ...initCode, ...uleb(stepCode.length), ...stepCode])
  return new Uint8Array(bytes)
}
