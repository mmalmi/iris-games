import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import type { MediaFrame } from '@iris/calls/protocolV3'
import { computePipLayout, startCapture, startPlayback } from '../src/live/media.ts'

function browser(t: TestContext, globals: Record<string, unknown>) {
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
}

test('capture is idle until requested, constrains size and releases only its own tracks', async (t) => {
  const keys: boolean[] = []
  let videoStopped = 0,
    closed = 0
  let paint: (now: number) => void = () => assert.fail('No paint handler')
  const video = {
    videoWidth: 1920,
    videoHeight: 1080,
    requestVideoFrameCallback(callback: typeof paint) {
      paint = callback
    },
    async play() {},
    pause() {},
  }
  const canvas = {
    width: 1920,
    height: 1080,
    captureStream: () => ({ getTracks: () => [{ stop: () => videoStopped++ }] }),
  } as unknown as HTMLCanvasElement
  const stream = {
    getAudioTracks: () => [{ stop: () => assert.fail('Stopped game sound') }],
  } as unknown as MediaStream
  const configs: VideoEncoderConfig[] = []
  browser(t, {
    AudioEncoder: undefined,
    document: { createElement: () => video },
    VideoEncoder: class {
      static async isConfigSupported() {
        return { supported: true }
      }
      encodeQueueSize = 0
      configure(config: VideoEncoderConfig) {
        configs.push(config)
      }
      encode(_: VideoFrame, { keyFrame }: VideoEncoderEncodeOptions) {
        keys.push(!!keyFrame)
      }
      close() {}
    },
    VideoFrame: class {
      close() {
        closed++
      }
    },
  })
  const capture = await startCapture(canvas, stream, () => assert.fail(), assert.fail)
  assert.equal(configs.length, 0)
  capture.setActive(true)
  paint(0)
  paint(50)
  capture.keyframe()
  paint(100)
  paint(1110)
  capture.setActive(false)
  paint(1200)
  capture.close()
  assert.deepEqual(
    configs.map(({ codec, width, height }) => [codec, width, height]),
    [['vp8', 640, 360]],
  )
  assert.deepEqual(keys, [true, false, true, true])
  assert.equal(closed, 4)
  assert.equal(videoStopped, 1)
})

function frame(seq: number, ms: number, key = false): MediaFrame {
  const bytes = key ? [0x10, 0, 0, 0x9d, 1, 0x2a, 128, 2, 104, 1] : [0x11, 0, 0]
  return { kind: 2, key, seq, timestamp: ms * 1000, bytes: Uint8Array.from(bytes) }
}

test('playback paces reordered frames across rollover, rejects unsafe headers and recovers at a key', async (t) => {
  let now = 0,
    ready = 0,
    closed = 0
  const decoded: number[] = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  function advance(ms: number) {
    now += ms
    t.mock.timers.tick(ms)
  }
  browser(t, {
    EncodedVideoChunk: class {
      timestamp: number
      constructor(chunk: EncodedVideoChunkInit) {
        this.timestamp = chunk.timestamp
      }
    },
    VideoDecoder: class {
      static async isConfigSupported() {
        return { supported: true }
      }
      decodeQueueSize = 0
      init: VideoDecoderInit
      constructor(init: VideoDecoderInit) {
        this.init = init
      }
      configure() {}
      decode(chunk: EncodedVideoChunk) {
        decoded.push(chunk.timestamp / 1000)
        this.init.output({
          displayWidth: 640,
          displayHeight: 360,
          close: () => closed++,
        } as unknown as VideoFrame)
      }
      close() {}
    },
  })
  const canvas = { getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement
  const playback = await startPlayback(canvas, () => ready++, assert.fail)
  const oversized = frame(0xfffffffc, 0, true)
  oversized.bytes[7] = 30
  playback.receive(oversized)
  playback.receive({ ...frame(0xfffffffd, 0), key: true })
  playback.receive(frame(0xfffffffe, 0))
  playback.receive(frame(0xffffffff, 0, true))
  playback.receive(frame(1, 100))
  playback.receive(frame(0, 50))
  playback.receive(frame(0, 50))
  advance(60)
  assert.equal(decoded.length, 0)
  advance(50)
  assert.deepEqual(decoded, [0])
  advance(100)
  assert.deepEqual(decoded, [0, 50, 100])
  playback.receive(frame(3, 200))
  playback.receive(frame(4, 250, true))
  advance(150)
  advance(2000)
  playback.receive(frame(5, 2270))
  playback.receive(frame(4, 250, true)) // stale key after a pause
  advance(100)
  playback.receive(frame(6, 2400))
  playback.close()
  advance(200)
  assert.deepEqual(decoded, [0, 50, 100, 250, 2270])
  assert.equal(ready, 1)
  assert.equal(closed, 5)
  assert.deepEqual([canvas.width, canvas.height], [640, 360])
})

test('computePipLayout keeps overlay inside bounds and center-crops camera aspect ratio', () => {
  const wide = computePipLayout(640, 360, 1280, 720)
  assert.ok(wide)
  assert.ok(wide.dx >= 0 && wide.dy >= 0)
  assert.ok(wide.dx + wide.dw <= 640)
  assert.ok(wide.dy + wide.dh <= 360)
  // 16:9 camera center-cropped to 4:3 (960x720 centered at sx=160)
  assert.equal(Math.round(wide.sw), 960)
  assert.equal(Math.round(wide.sx), 160)
  assert.equal(wide.sh, 720)

  const tall = computePipLayout(640, 360, 240, 320)
  assert.ok(tall)
  assert.equal(Math.round(tall.sh), 180)
  assert.equal(Math.round(tall.sy), 70)
  assert.equal(computePipLayout(0, 360, 320, 240), null)
})

test('capture skips composite canvas when camera is off and composites PiP without stopping caller camera', async (t) => {
  let paint: (now: number) => void = () => assert.fail('No paint handler')
  let createdCanvases = 0
  let drawImageCalls = 0
  const frameSources: unknown[] = []
  const gameVideo = {
    videoWidth: 1280,
    videoHeight: 720,
    requestVideoFrameCallback(callback: typeof paint) {
      paint = callback
    },
    async play() {},
    pause() {},
  }
  const camVideo = {
    readyState: 4,
    videoWidth: 320,
    videoHeight: 240,
    srcObject: null as unknown,
    async play() {},
    pause() {},
  }
  let videoCount = 0
  const compositeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage() {
        drawImageCalls++
      },
      save() {},
      restore() {},
      beginPath() {},
      rect() {},
      clip() {},
      translate() {},
      scale() {},
      stroke() {},
      strokeStyle: '',
      lineWidth: 0,
    }),
  }
  const canvas = {
    width: 1280,
    height: 720,
    captureStream: () => ({ getTracks: () => [{ stop() {} }] }),
  } as unknown as HTMLCanvasElement
  const cameraStream = {
    getVideoTracks: () => [{ stop: () => assert.fail('Stopped caller camera') }],
  } as unknown as MediaStream

  browser(t, {
    AudioEncoder: undefined,
    Path2D: undefined,
    document: {
      createElement(tag: string) {
        if (tag === 'canvas') {
          createdCanvases++
          return compositeCanvas
        }
        return videoCount++ === 0 ? gameVideo : camVideo
      },
    },
    VideoEncoder: class {
      static async isConfigSupported() {
        return { supported: true }
      }
      encodeQueueSize = 0
      configure() {}
      encode() {}
      close() {}
    },
    VideoFrame: class {
      constructor(src: unknown) {
        frameSources.push(src)
      }
      close() {}
    },
  })

  const capture = await startCapture(canvas, undefined, () => {}, assert.fail)
  capture.setActive(true)
  // Fast path: camera off creates zero composite canvas and passes game video directly.
  paint(0)
  assert.equal(createdCanvases, 0)
  assert.equal(drawImageCalls, 0)
  assert.equal(frameSources[0], gameVideo)

  // Enabling camera lazily allocates one composite canvas and draws game + camera PiP.
  capture.setCamera(cameraStream)
  paint(50)
  assert.equal(createdCanvases, 1)
  assert.equal(drawImageCalls, 2)
  assert.equal(frameSources[1], compositeCanvas)
  assert.deepEqual([compositeCanvas.width, compositeCanvas.height], [640, 360])

  // Disabling camera returns immediately to direct zero-overhead video path.
  capture.setCamera(undefined)
  paint(100)
  assert.equal(drawImageCalls, 2)
  assert.equal(frameSources[2], gameVideo)
  capture.close()
})
