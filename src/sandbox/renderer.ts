import { appAssetPath } from '../site-links.ts'
import {
  DRAW_ALPHA_CUTOUT,
  DRAW_BYTES,
  DRAW_DOUBLE_SIDED,
  DRAW_LINES,
  DRAW_OVERLAY,
  DRAW_TRANSLUCENT,
  DRAW_UNLIT,
  HUD_CLIP,
  HUD_RECT,
  HUD_SPRITE,
  HUD_TEXT,
  MESH_ALPHA_CUTOUT,
  MESH_DOUBLE_SIDED,
  MESH_LINES,
  MESH_OP_DELETE,
  MESH_OP_UPLOAD,
  MESH_SKINNED,
  MESH_TRANSLUCENT,
  MESH_UNLIT,
  SKINNED_VERTEX_BYTES,
  TEX_INDEXED,
  TEX_MIPMAP,
  TEX_NEAREST,
  TEX_REPEAT,
  VERTEX_BYTES,
  resolveHudText,
  type AudioCueData,
  type FramePacket,
  type HudCommand,
  type MeshOp,
  type SceneData,
  type TexUpload,
} from './abi.ts'

type GpuMesh = {
  vao: WebGLVertexArrayObject
  vbo: WebGLBuffer
  vboCap: number
  ibo?: WebGLBuffer
  iboCap: number
  vertexCount: number
  stride: number
  screenQuad?: boolean
  indexCount: number
  texId: number
  flags: number
}

type GpuTex = {
  glTex: WebGLTexture
  palTex?: WebGLTexture
  lastPal?: Uint8Array
  indexed?: boolean
  packedIndexed?: boolean
  width: number
  height: number
  flags?: number
  rawRgba?: Uint8Array
  canvas?: HTMLCanvasElement | ImageBitmap
  usedAsHudSprite?: boolean
}

function isScreenTexFlags(flags: number | undefined): boolean {
  return flags === TEX_NEAREST || flags === (TEX_NEAREST | TEX_INDEXED)
}

function palettesEqual(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < 1024; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function expandIndexedRgba(data: Uint8Array, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const count = width * height
  const out = new Uint8ClampedArray(count * 4)
  for (let i = 0; i < count; i++) {
    const p = data[1024 + i] << 2
    const d = i << 2
    out[d] = data[p]
    out[d + 1] = data[p + 1]
    out[d + 2] = data[p + 2]
    out[d + 3] = data[p + 3]
  }
  return out
}

function hudCommandsEqual(a: HudCommand[], b: HudCommand[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.op !== y.op || x.x !== y.x || x.y !== y.y) return false
    if (x.op === HUD_CLIP && y.op === HUD_CLIP) {
      if (x.w !== y.w || x.h !== y.h) return false
    } else if (x.op === HUD_RECT && y.op === HUD_RECT) {
      if (x.w !== y.w || x.h !== y.h || x.rgba !== y.rgba) return false
    } else if (x.op === HUD_TEXT && y.op === HUD_TEXT) {
      if (x.rgba !== y.rgba || x.align !== y.align || x.flags !== y.flags || x.size !== y.size || x.text !== y.text)
        return false
    } else if (x.op === HUD_SPRITE && y.op === HUD_SPRITE) {
      if (
        x.rgba !== y.rgba ||
        x.texId !== y.texId ||
        x.w !== y.w ||
        x.h !== y.h ||
        x.u0 !== y.u0 ||
        x.v0 !== y.v0 ||
        x.u1 !== y.u1 ||
        x.v1 !== y.v1
      ) {
        return false
      }
    } else {
      return false
    }
  }
  return true
}

// Software-rendered games upload one picture on two triangles. Only use
// source resolution when the picture maps exactly to the whole viewport.
function isScreenQuad(vertices: ArrayBuffer) {
  const values = new Float32Array(vertices, 0, 6 * (VERTEX_BYTES / 4))
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]
  return corners.every(([x, y], i) => {
    const off = i * (VERTEX_BYTES / 4)
    return values[off] === x && values[off + 1] === y && values[off + 2] === 0 &&
      values[off + 6] === (x + 1) / 2 && values[off + 7] === (1 - y) / 2
  })
}

function isIdentity(matrix: Float32Array) {
  return matrix.every((v, i) => v === (i % 5 === 0 ? 1 : 0))
}

const BLIT_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1);
  vUv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}`

const BLIT_FS = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texture(uTex, vUv);
}`

const BLIT_INDEXED_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uPal;
out vec4 fragColor;
void main() {
  int idx = int(texture(uTex, vUv).r * 255.0 + 0.5);
  fragColor = texelFetch(uPal, ivec2(idx, 0), 0);
}`

// Four 8-bit palette indices packed per RGBA8 texel so WebGL uploads stay 4-byte aligned
// and use native 32-bit GPU texture uploads (4x fewer texels for the driver to swizzle).
const BLIT_INDEXED_PACKED_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uPal;
out vec4 fragColor;
void main() {
  ivec2 sz = textureSize(uTex, 0);
  int fullW = sz.x * 4;
  int px = clamp(int(vUv.x * float(fullW)), 0, fullW - 1);
  int py = clamp(int(vUv.y * float(sz.y)), 0, sz.y - 1);
  vec4 p = texelFetch(uTex, ivec2(px >> 2, py), 0);
  int lane = px & 3;
  float r = lane == 0 ? p.r : lane == 1 ? p.g : lane == 2 ? p.b : p.a;
  fragColor = texelFetch(uPal, ivec2(int(r * 255.0 + 0.5), 0), 0);
}`

const SKY_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.9999, 1.0);
}`

const SKY_FS = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform vec4 uSkyTop;
uniform vec4 uSkyHorizon;
out vec4 fragColor;
void main() {
  float t = clamp(pow(clamp(vUv.y, 0.0, 1.0), 0.72), 0.0, 1.0);
  fragColor = vec4(mix(uSkyHorizon.rgb, uSkyTop.rgb, t), 1.0);
}`

const MESH_VS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUv;
layout(location=3) in vec4 aColor;

uniform mat4 uViewProj;
uniform mat4 uModel;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out vec4 vColor;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = mat3(uModel) * aNormal;
  vUv = aUv;
  vColor = aColor;
  gl_Position = uViewProj * wp;
}`

const MESH_FS = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in vec4 vColor;

uniform sampler2D uTex;
uniform sampler2D uPal;
uniform vec4 uTint;
uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;
uniform int uFlags;

out vec4 fragColor;

void main() {
  vec4 tex;
  if ((uFlags & 16) != 0) {
    ivec2 sz = textureSize(uTex, 0);
    int fullW = sz.x * 4;
    vec2 uv = clamp(vUv, 0.0, 0.999999);
    int px = clamp(int(uv.x * float(fullW)), 0, fullW - 1);
    int py = clamp(int(uv.y * float(sz.y)), 0, sz.y - 1);
    vec4 p = texelFetch(uTex, ivec2(px >> 2, py), 0);
    int lane = px & 3;
    float r = lane == 0 ? p.r : lane == 1 ? p.g : lane == 2 ? p.b : p.a;
    tex = texelFetch(uPal, ivec2(int(r * 255.0 + 0.5), 0), 0);
  } else if ((uFlags & 8) != 0) {
    tex = texelFetch(uPal, ivec2(int(texture(uTex, vUv).r * 255.0 + 0.5), 0), 0);
  } else {
    tex = texture(uTex, vUv);
  }
  vec4 base = tex * vColor * uTint;
  if ((uFlags & 1) != 0 && base.a < 0.45) discard;

  vec3 col = base.rgb;
  if ((uFlags & 2) == 0) {
    vec3 n = length(vNormal) > 0.001 ? normalize(vNormal) : vec3(0.0, 1.0, 0.0);
    float ndl = max(dot(n, uSunDir), 0.0);
    float hemi = 0.5 + 0.5 * n.y;
    vec3 light = uAmbientColor * mix(0.68, 1.08, hemi) + uSunColor * ndl;
    col *= light;
  }

  if ((uFlags & 4) != 0 && uFogRange.y > uFogRange.x) {
    float dist = length(vWorldPos - uCameraPos);
    float f = clamp((dist - uFogRange.x) / (uFogRange.y - uFogRange.x), 0.0, 1.0);
    col = mix(col, uFogColor, f * f);
  }

  fragColor = vec4(col, base.a);
}`

const INV255 = 1 / 255
const cssRgbaCache = new Map<number, string>()

function cssRgba(packed: number): string {
  const key = packed >>> 0
  let s = cssRgbaCache.get(key)
  if (s === undefined) {
    if (cssRgbaCache.size >= 256) cssRgbaCache.clear()
    const r = key & 0xff
    const g = (key >>> 8) & 0xff
    const b = (key >>> 16) & 0xff
    const a = ((key >>> 24) & 0xff) * INV255
    s = `rgba(${r},${g},${b},${a.toFixed(3)})`
    cssRgbaCache.set(key, s)
  }
  return s
}

function compileProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string) {
  const vs = gl.createShader(gl.VERTEX_SHADER)!
  gl.shaderSource(vs, vsSrc)
  gl.compileShader(vs)
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    throw Error('Vertex shader error: ' + gl.getShaderInfoLog(vs))
  }
  const fs = gl.createShader(gl.FRAGMENT_SHADER)!
  gl.shaderSource(fs, fsSrc)
  gl.compileShader(fs)
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    throw Error('Fragment shader error: ' + gl.getShaderInfoLog(fs))
  }
  const prog = gl.createProgram()!
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw Error('Program link error: ' + gl.getProgramInfoLog(prog))
  }
  return prog
}

export class SandboxAudio {
  private ctx?: AudioContext
  private master?: GainNode
  private tap?: MediaStreamAudioDestinationNode
  private noiseBuf?: AudioBuffer
  private pcmNode?: AudioWorkletNode
  private pcmWorkletState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle'
  private lastCue = 0
  private pcmNextTime = 0
  private onRecycle?: (buf: ArrayBuffer) => void
  enabled = true

  constructor(onRecycle?: (buf: ArrayBuffer) => void) {
    this.onRecycle = onRecycle
  }

  private initPcmWorklet(ctx: AudioContext, master: GainNode) {
    if (this.pcmWorkletState !== 'idle') return
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      this.pcmWorkletState = 'failed'
      return
    }
    this.pcmWorkletState = 'loading'
    const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : location.href
    const url = new URL(appAssetPath('pcm-worklet.js'), base).href
    void ctx.audioWorklet
      .addModule(url)
      .then(() => {
        if (this.ctx !== ctx || this.master !== master) return
        const node = new AudioWorkletNode(ctx, 'sandbox-pcm-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        })
        node.port.onmessage = ({ data }) => {
          if (data?.recycle instanceof ArrayBuffer && data.recycle.byteLength > 0) {
            this.onRecycle?.(data.recycle)
          }
        }
        node.connect(master)
        this.pcmNode = node
        this.pcmWorkletState = 'ready'
      })
      .catch(() => {
        if (this.ctx === ctx) this.pcmWorkletState = 'failed'
      })
  }

  private ensure() {
    if (!this.enabled) return
    if (!this.ctx) {
      this.ctx = new AudioContext()
      this.master = this.ctx.createGain()
      this.master.gain.value = 0.95
      this.master.connect(this.ctx.destination)
      this.pcmWorkletState = 'idle'
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {})
    return this.ctx
  }

  unlock() {
    this.ensure()
  }

  setEnabled(on: boolean) {
    this.enabled = on
    this.pcmNextTime = 0
    this.pcmNode?.port.postMessage({ reset: true })
    if (on) {
      this.ensure()
      return
    }
    if (this.ctx) void this.ctx.suspend().catch(() => {})
  }

  capture() {
    const ctx = this.ensure()
    if (!ctx || !this.master) return undefined
    if (!this.tap) {
      this.tap = ctx.createMediaStreamDestination()
      this.master.connect(this.tap)
    }
    return this.tap.stream
  }

  stopCapture() {
    if (!this.tap) return
    this.master?.disconnect(this.tap)
    for (const t of this.tap.stream.getTracks()) t.stop()
    this.tap = undefined
  }

  play(cues: AudioCueData[]) {
    if (!cues.length || !this.enabled) return
    const ctx = this.ctx
    if (!ctx || !this.master) return
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      return
    }
    if (ctx.state !== 'running') return
    const now = ctx.currentTime
    if (now < this.lastCue) return
    this.lastCue = now + 0.025
    for (const cue of cues.slice(0, 6)) {
      const freq = Math.max(40, Math.min(4000, Number.isFinite(cue.freq) ? cue.freq : 220))
      const dur = Math.max(0.02, Math.min(1.2, (Number.isFinite(cue.durMs) ? cue.durMs : 80) / 1000))
      const rawGain = Math.max(0, Math.min(0.85, Number.isFinite(cue.gain) ? cue.gain : 0.3))
      // Bandpass-filtered noise loses most broadband energy; apply makeup gain so footsteps & digging are audible.
      const gainVal = cue.kind === 4 ? Math.min(0.95, rawGain * 2.8) : Math.min(0.9, rawGain * 1.35)
      const panVal = Math.max(-1, Math.min(1, Number.isFinite(cue.pan) ? cue.pan : 0))
      if (gainVal <= 0.001) continue

      const g = ctx.createGain()
      g.gain.setValueAtTime(gainVal, now)
      g.gain.exponentialRampToValueAtTime(0.001, now + dur)
      const p = ctx.createStereoPanner()
      p.pan.value = panVal
      g.connect(p).connect(this.master)

      if (cue.kind === 4) {
        if (!this.noiseBuf) {
          this.noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
          const ch = this.noiseBuf.getChannelData(0)
          for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1
        }
        const src = ctx.createBufferSource()
        src.buffer = this.noiseBuf
        const filter = ctx.createBiquadFilter()
        filter.type = 'bandpass'
        filter.frequency.value = freq
        filter.Q.value = 0.85
        src.connect(filter).connect(g)
        src.start(now, Math.random() * 0.5, dur)
      } else {
        const osc = ctx.createOscillator()
        osc.type = cue.kind === 2 ? 'triangle' : cue.kind === 3 ? 'square' : 'sine'
        osc.frequency.setValueAtTime(freq, now)
        if (cue.kind === 5) {
          osc.frequency.setValueAtTime(freq * 1.25, now + dur * 0.45)
        }
        osc.connect(g)
        osc.start(now)
        osc.stop(now + dur + 0.01)
      }
    }
  }

  playPcm(buf: ArrayBuffer, sampleRate: number): boolean {
    if (!this.enabled || !buf.byteLength) return false
    const ctx = this.ctx
    if (!ctx || !this.master) return false
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      return false
    }
    if (ctx.state !== 'running') return false
    const rate = Math.max(8000, Math.min(48000, sampleRate | 0))
    if (this.pcmWorkletState === 'idle') {
      this.initPcmWorklet(ctx, this.master)
    }
    if (this.pcmNode && this.pcmWorkletState === 'ready') {
      this.pcmNode.port.postMessage({ buf, rate }, [buf])
      return true
    }
    const pcm = new Int16Array(buf)
    const frames = pcm.length >> 1
    if (frames <= 0) return false
    const audioBuf = ctx.createBuffer(2, frames, rate)
    const left = audioBuf.getChannelData(0)
    const right = audioBuf.getChannelData(1)
    const scale = 1 / 32768
    for (let i = 0; i < frames; i++) {
      left[i] = pcm[i * 2] * scale
      right[i] = pcm[i * 2 + 1] * scale
    }
    const now = ctx.currentTime
    if (this.pcmNextTime < now + 0.004 || this.pcmNextTime > now + 0.25) {
      // Leave room for one late frame on slow displays. Keep the existing
      // low latency for steady 60 Hz play and never grow an unbounded queue.
      this.pcmNextTime = now + Math.min(0.1, Math.max(0.035, frames / rate + 0.008))
    }
    const src = ctx.createBufferSource()
    src.buffer = audioBuf
    src.connect(this.master)
    src.start(this.pcmNextTime)
    this.pcmNextTime += frames / rate
    return false
  }

  dispose() {
    this.stopCapture()
    this.pcmNextTime = 0
    this.pcmNode?.disconnect()
    this.pcmNode = undefined
    this.pcmWorkletState = 'idle'
    void this.ctx?.close().catch(() => {})
    this.ctx = this.master = this.noiseBuf = undefined
  }
}

export class SandboxRenderer {
  // Optional renderers finish pipeline creation before the first mesh upload,
  // even when a game has no image assets.
  readonly ready?: Promise<void>
  protected glCanvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private hud: CanvasRenderingContext2D
  private nativeFillText: CanvasRenderingContext2D['fillText']
  private hudDirty = false
  private hudHidden = false
  private lastHudOps: HudCommand[] = []
  private lastHudW = 0
  private lastHudH = 0
  private lastHudDpr = 0
  private lastHudNames?: ReadonlyMap<number, string>
  private skyProg!: WebGLProgram
  private blitProg!: WebGLProgram
  private blitIndexedProg!: WebGLProgram
  private blitIndexedPackedProg!: WebGLProgram
  private meshProg!: WebGLProgram
  private skyVao!: WebGLVertexArrayObject
  private meshes = new Map<number, GpuMesh>()
  protected textures = new Map<number, GpuTex>()
  private uSkyTop!: WebGLUniformLocation
  private uSkyHorizon!: WebGLUniformLocation
  private uViewProj!: WebGLUniformLocation
  private uModel!: WebGLUniformLocation
  private uTex!: WebGLUniformLocation
  private uPal!: WebGLUniformLocation
  private uTint!: WebGLUniformLocation
  private uCameraPos!: WebGLUniformLocation
  private uSunDir!: WebGLUniformLocation
  private uSunColor!: WebGLUniformLocation
  private uAmbientColor!: WebGLUniformLocation
  private uFogColor!: WebGLUniformLocation
  private uFogRange!: WebGLUniformLocation
  private uFlags!: WebGLUniformLocation
  private glStateMode: 'none' | 'blit' | 'blit-indexed' | 'blit-indexed-packed' | 'scene' = 'none'
  private unpackAlignment = 4
  private boundTex: WebGLTexture | null = null
  private boundPalTex: WebGLTexture | null = null
  private lastViewportW = 0
  private lastViewportH = 0
  private opaquePass: number[] = []
  private opaqueMeshes: GpuMesh[] = []
  private translucentPass: number[] = []
  private translucentMeshes: GpuMesh[] = []
  private overlayPass: number[] = []
  private overlayMeshes: GpuMesh[] = []

  constructor(glCanvas: HTMLCanvasElement, hudCanvas: HTMLCanvasElement) {
    if (typeof WebGL2RenderingContext === 'undefined') {
      throw Error('WebGL 2 is required to play this game.')
    }
    const hud = hudCanvas.getContext('2d')
    if (!hud) throw Error('Canvas 2D is unavailable.')
    this.glCanvas = glCanvas
    this.hud = hud
    this.nativeFillText = hud.fillText
    hudCanvas.style.display = 'none'
    this.hudHidden = true
  }

  private lastDraws = 0

  getStats(): {
    backend: 'WebGPU' | 'WebGL'
    width: number
    height: number
    draws: number
    drawCalls: number
    renderScale?: number
  } {
    return {
      backend: 'WebGL',
      width: this.glCanvas.width,
      height: this.glCanvas.height,
      draws: this.lastDraws,
      drawCalls: this.lastDraws,
      renderScale: 1,
    }
  }

  private setUnpackAlignment(gl: WebGL2RenderingContext, align: 1 | 4) {
    if (this.unpackAlignment !== align) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, align)
      this.unpackAlignment = align
    }
  }

  private ensureGl(antialias: boolean): WebGL2RenderingContext {
    if (this.gl) return this.gl
    const gl = this.glCanvas.getContext('webgl2', {
      antialias,
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    })
    if (!gl) throw Error('WebGL 2 is required to play this game.')
    this.gl = gl
    this.skyProg = compileProgram(gl, SKY_VS, SKY_FS)
    this.blitProg = compileProgram(gl, BLIT_VS, BLIT_FS)
    this.blitIndexedProg = compileProgram(gl, BLIT_VS, BLIT_INDEXED_FS)
    this.blitIndexedPackedProg = compileProgram(gl, BLIT_VS, BLIT_INDEXED_PACKED_FS)
    this.meshProg = compileProgram(gl, MESH_VS, MESH_FS)
    this.skyVao = gl.createVertexArray()!

    this.uSkyTop = gl.getUniformLocation(this.skyProg, 'uSkyTop')!
    this.uSkyHorizon = gl.getUniformLocation(this.skyProg, 'uSkyHorizon')!
    this.uViewProj = gl.getUniformLocation(this.meshProg, 'uViewProj')!
    this.uModel = gl.getUniformLocation(this.meshProg, 'uModel')!
    this.uTex = gl.getUniformLocation(this.meshProg, 'uTex')!
    this.uPal = gl.getUniformLocation(this.meshProg, 'uPal')!
    this.uTint = gl.getUniformLocation(this.meshProg, 'uTint')!
    this.uCameraPos = gl.getUniformLocation(this.meshProg, 'uCameraPos')!
    this.uSunDir = gl.getUniformLocation(this.meshProg, 'uSunDir')!
    this.uSunColor = gl.getUniformLocation(this.meshProg, 'uSunColor')!
    this.uAmbientColor = gl.getUniformLocation(this.meshProg, 'uAmbientColor')!
    this.uFogColor = gl.getUniformLocation(this.meshProg, 'uFogColor')!
    this.uFogRange = gl.getUniformLocation(this.meshProg, 'uFogRange')!
    this.uFlags = gl.getUniformLocation(this.meshProg, 'uFlags')!

    gl.useProgram(this.blitProg)
    gl.uniform1i(gl.getUniformLocation(this.blitProg, 'uTex'), 0)
    gl.useProgram(this.blitIndexedProg)
    gl.uniform1i(gl.getUniformLocation(this.blitIndexedProg, 'uTex'), 0)
    gl.uniform1i(gl.getUniformLocation(this.blitIndexedProg, 'uPal'), 1)
    gl.useProgram(this.blitIndexedPackedProg)
    gl.uniform1i(gl.getUniformLocation(this.blitIndexedPackedProg, 'uTex'), 0)
    gl.uniform1i(gl.getUniformLocation(this.blitIndexedPackedProg, 'uPal'), 1)
    gl.useProgram(this.meshProg)
    gl.uniform1i(this.uTex, 0)
    gl.uniform1i(this.uPal, 1)
    gl.useProgram(null)

    this.unpackAlignment = 4

    // Slot 0: solid white fallback texture.
    const white = new Uint8Array([255, 255, 255, 255])
    this.uploadRawTexture(0, 1, 1, TEX_NEAREST, white, false)
    const fallbackTex = this.textures.get(0)!.glTex
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, fallbackTex)
    this.boundPalTex = fallbackTex
    gl.activeTexture(gl.TEXTURE0)
    return gl
  }

  private isInitialScreenQuad(frame: FramePacket): boolean {
    if (frame.drawsCount !== 1 || !frame.draws || !frame.scene || frame.scene.flags !== 0) return false
    const draw = new DataView(frame.draws)
    const meshId = draw.getUint32(0, true)
    const dFlags = draw.getUint32(4, true)
    if (dFlags & (DRAW_LINES | DRAW_ALPHA_CUTOUT | DRAW_TRANSLUCENT | DRAW_OVERLAY)) return false
    const meshOp = frame.meshOps.find((op) => op.op === MESH_OP_UPLOAD && op.meshId === meshId)
    if (!meshOp || meshOp.op !== MESH_OP_UPLOAD) return false
    if (!(meshOp.flags & MESH_UNLIT) || (meshOp.flags & (MESH_LINES | MESH_SKINNED))) return false
    if (meshOp.vertexCount !== 6 || meshOp.indexCount !== 0 || !isScreenQuad(meshOp.vertices)) return false
    const texId = (draw.getUint32(12, true) & 0xffff) || meshOp.texId
    const texOp = frame.texOps.find((op) => op.texId === texId)
    if (!texOp || !isScreenTexFlags(texOp.flags)) return false
    return isIdentity(frame.scene.viewProj) && isIdentity(new Float32Array(frame.draws, 16, 16))
  }

  async loadAssetTexture(slot: number, bytes: Uint8Array, mime: string) {
    const blob = new Blob([bytes as BlobPart], { type: mime })
    const bitmap = await createImageBitmap(blob)
    const gl = this.ensureGl(true)
    const existing = this.textures.get(slot)
    if (existing) {
      if (this.boundTex === existing.glTex) this.boundTex = null
      gl.deleteTexture(existing.glTex)
      if (existing.palTex) {
        if (this.boundPalTex === existing.palTex) this.boundPalTex = null
        gl.deleteTexture(existing.palTex)
      }
      if (existing.canvas && 'close' in existing.canvas) existing.canvas.close()
    }
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    this.boundTex = tex
    this.setUnpackAlignment(gl, 4)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
    gl.generateMipmap(gl.TEXTURE_2D)
    this.textures.set(slot, { glTex: tex, width: bitmap.width, height: bitmap.height, canvas: bitmap })
  }

  private uploadRawTexture(
    slot: number,
    width: number,
    height: number,
    flags: number,
    rgba: Uint8Array,
    neededByHudSprite: boolean,
  ): boolean {
    const gl = this.gl!
    const existing = this.textures.get(slot)
    const indexed = (flags & TEX_INDEXED) !== 0
    const mipmap = (flags & TEX_MIPMAP) !== 0
    const repeat = (flags & TEX_REPEAT) !== 0
    const nearest = (flags & TEX_NEAREST) !== 0
    const packedIndexed = indexed && !mipmap && !repeat && nearest && (width & 3) === 0
    if (
      existing &&
      existing.width === width &&
      existing.height === height &&
      existing.flags === flags &&
      Boolean(existing.packedIndexed) === packedIndexed &&
      !mipmap &&
      (!indexed || Boolean(existing.palTex))
    ) {
      if (this.boundTex !== existing.glTex) {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, existing.glTex)
        this.boundTex = existing.glTex
      }
      if (indexed) {
        const pal = rgba.subarray(0, 1024)
        const indices = rgba.subarray(1024, 1024 + width * height)
        if (packedIndexed) {
          this.setUnpackAlignment(gl, 4)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width >> 2, height, gl.RGBA, gl.UNSIGNED_BYTE, indices)
        } else {
          this.setUnpackAlignment(gl, (width & 3) === 0 ? 4 : 1)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RED, gl.UNSIGNED_BYTE, indices)
        }
        if (!existing.lastPal || !palettesEqual(existing.lastPal, pal)) {
          existing.lastPal ??= new Uint8Array(1024)
          existing.lastPal.set(pal)
          gl.activeTexture(gl.TEXTURE1)
          if (this.boundPalTex !== existing.palTex!) {
            gl.bindTexture(gl.TEXTURE_2D, existing.palTex!)
            this.boundPalTex = existing.palTex!
          }
          this.setUnpackAlignment(gl, 4)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, pal)
          gl.activeTexture(gl.TEXTURE0)
        }
      } else {
        this.setUnpackAlignment(gl, 4)
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
      }
      if (neededByHudSprite) existing.usedAsHudSprite = true
      if (existing.canvas && 'close' in existing.canvas) existing.canvas.close()
      existing.canvas = undefined
      if (slot > 0 && existing.usedAsHudSprite) {
        existing.rawRgba = rgba
        return false
      }
      existing.rawRgba = undefined
      return slot > 0
    }
    if (existing) {
      if (this.boundTex === existing.glTex) this.boundTex = null
      gl.deleteTexture(existing.glTex)
      if (existing.palTex) {
        if (this.boundPalTex === existing.palTex) this.boundPalTex = null
        gl.deleteTexture(existing.palTex)
      }
      if (existing.canvas && 'close' in existing.canvas) existing.canvas.close()
    }
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    this.boundTex = tex

    let palTex: WebGLTexture | undefined
    let lastPal: Uint8Array | undefined
    if (indexed) {
      const pal = rgba.subarray(0, 1024)
      const indices = rgba.subarray(1024, 1024 + width * height)
      if (packedIndexed) {
        this.setUnpackAlignment(gl, 4)
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width >> 2, height)
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width >> 2, height, gl.RGBA, gl.UNSIGNED_BYTE, indices)
      } else {
        this.setUnpackAlignment(gl, (width & 3) === 0 ? 4 : 1)
        if (!mipmap) {
          gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, width, height)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RED, gl.UNSIGNED_BYTE, indices)
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, indices)
        }
      }
      palTex = gl.createTexture()!
      lastPal = new Uint8Array(1024)
      lastPal.set(pal)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, palTex)
      this.boundPalTex = palTex
      this.setUnpackAlignment(gl, 4)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, pal)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.activeTexture(gl.TEXTURE0)
    } else {
      this.setUnpackAlignment(gl, 4)
      if (!mipmap) {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
      }
    }

    const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, nearest ? gl.NEAREST : gl.LINEAR)
    if (mipmap) {
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        nearest ? gl.NEAREST_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_LINEAR,
      )
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, nearest ? gl.NEAREST : gl.LINEAR)
    }

    const usedAsHudSprite = Boolean(existing?.usedAsHudSprite || neededByHudSprite)
    this.textures.set(slot, {
      glTex: tex,
      palTex,
      lastPal,
      indexed,
      packedIndexed,
      width,
      height,
      flags,
      rawRgba: slot > 0 ? rgba : undefined,
      usedAsHudSprite,
    })
    return false
  }

  private applyTexOps(
    ops: TexUpload[],
    hudSpriteIds: Set<number> | null,
    updatedTexIds: Set<number> | null,
    recyclable: ArrayBuffer[],
  ) {
    for (const op of ops) {
      updatedTexIds?.add(op.texId)
      const neededByHud = Boolean(hudSpriteIds?.has(op.texId))
      const canRecycle = this.uploadRawTexture(op.texId, op.width, op.height, op.flags, new Uint8Array(op.rgba), neededByHud)
      if (canRecycle) recyclable.push(op.rgba)
    }
  }

  private applyMeshOps(ops: MeshOp[], recyclable: ArrayBuffer[]) {
    const gl = this.gl!
    this.glStateMode = 'none'
    for (const op of ops) {
      if (op.op === MESH_OP_DELETE) {
        const m = this.meshes.get(op.meshId)
        if (m) {
          gl.deleteVertexArray(m.vao)
          gl.deleteBuffer(m.vbo)
          if (m.ibo) gl.deleteBuffer(m.ibo)
          this.meshes.delete(op.meshId)
        }
        continue
      }
      if (op.op === MESH_OP_UPLOAD) {
        const stride = (op.flags & MESH_SKINNED) !== 0 ? SKINNED_VERTEX_BYTES : VERTEX_BYTES
        let m = this.meshes.get(op.meshId)
        const isNew = !m
        if (!m) {
          const vao = gl.createVertexArray()!
          const vbo = gl.createBuffer()!
          gl.bindVertexArray(vao)
          gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
          gl.enableVertexAttribArray(0)
          gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0)
          gl.enableVertexAttribArray(1)
          gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12)
          gl.enableVertexAttribArray(2)
          gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24)
          gl.enableVertexAttribArray(3)
          gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, stride, 32)
          m = {
            vao,
            vbo,
            vboCap: 0,
            iboCap: 0,
            vertexCount: 0,
            stride,
            indexCount: 0,
            texId: op.texId,
            flags: op.flags,
          }
          this.meshes.set(op.meshId, m)
        } else {
          gl.bindVertexArray(m.vao)
          gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo)
          if (m.stride !== stride) {
            gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0)
            gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12)
            gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24)
            gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, stride, 32)
            m.stride = stride
          }
        }
        const vBytes = op.vertexCount * stride
        if (vBytes > 0) {
          const vView = new Uint8Array(op.vertices, 0, vBytes)
          if (isNew) {
            gl.bufferData(gl.ARRAY_BUFFER, vView, gl.STATIC_DRAW)
            m.vboCap = vBytes
          } else if (m.vboCap >= vBytes && (m.vboCap <= 65_536 || m.vboCap <= vBytes * 4)) {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, vView)
          } else {
            const cap = vBytes > m.vboCap ? Math.min(Math.max(vBytes, m.vboCap * 2), vBytes * 2) : vBytes
            if (cap === vBytes) {
              gl.bufferData(gl.ARRAY_BUFFER, vView, gl.DYNAMIC_DRAW)
            } else {
              gl.bufferData(gl.ARRAY_BUFFER, cap, gl.DYNAMIC_DRAW)
              gl.bufferSubData(gl.ARRAY_BUFFER, 0, vView)
            }
            m.vboCap = cap
          }
        } else if (isNew) {
          gl.bufferData(gl.ARRAY_BUFFER, 0, gl.STATIC_DRAW)
          m.vboCap = 0
        }
        m.screenQuad = op.vertexCount === 6 && !op.indexCount && isScreenQuad(op.vertices)
        m.vertexCount = op.vertexCount
        m.texId = op.texId
        m.flags = op.flags
        if (op.indices && op.indexCount > 0) {
          const iBytes = op.indexCount * 4
          const iView = new Uint8Array(op.indices, 0, iBytes)
          const newIbo = !m.ibo
          if (!m.ibo) m.ibo = gl.createBuffer()!
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ibo)
          if (newIbo) {
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, iView, gl.STATIC_DRAW)
            m.iboCap = iBytes
          } else if (m.iboCap >= iBytes && (m.iboCap <= 65_536 || m.iboCap <= iBytes * 4)) {
            gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, iView)
          } else {
            const cap = iBytes > m.iboCap ? Math.min(Math.max(iBytes, m.iboCap * 2), iBytes * 2) : iBytes
            if (cap === iBytes) {
              gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, iView, gl.DYNAMIC_DRAW)
            } else {
              gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, cap, gl.DYNAMIC_DRAW)
              gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, iView)
            }
            m.iboCap = cap
          }
          m.indexCount = op.indexCount
        } else {
          m.indexCount = 0
        }
        gl.bindVertexArray(null)
        if (op.vertices.byteLength > 0) recyclable.push(op.vertices)
        if (op.indices && op.indices.byteLength > 0) recyclable.push(op.indices)
      }
    }
  }

  private screenTexture(frame: FramePacket): { tex: GpuTex; fastBlit: boolean } | undefined {
    if (frame.drawsCount !== 1 || !frame.draws || !frame.scene || frame.scene.flags !== 0) return
    const draw = new DataView(frame.draws)
    const mesh = this.meshes.get(draw.getUint32(0, true))
    if (!mesh?.screenQuad || !(mesh.flags & MESH_UNLIT) || mesh.flags & MESH_LINES) return
    const dFlags = draw.getUint32(4, true)
    if (dFlags & DRAW_LINES) return
    const tex = this.textures.get(draw.getUint32(12, true) || mesh.texId)
    if (!tex || !isScreenTexFlags(tex.flags)) return
    if (!isIdentity(frame.scene.viewProj) || !isIdentity(new Float32Array(frame.draws, 16, 16))) return
    const tint = draw.getUint32(8, true)
    const opaqueBlit =
      (tint === 0 || tint === 0xffffffff) &&
      (dFlags & (DRAW_ALPHA_CUTOUT | DRAW_TRANSLUCENT | DRAW_OVERLAY)) === 0 &&
      (mesh.flags & (MESH_ALPHA_CUTOUT | MESH_TRANSLUCENT)) === 0
    return { tex, fastBlit: opaqueBlit }
  }

  private drawScreenBlit(gl: WebGL2RenderingContext, tex: GpuTex) {
    const mode =
      tex.indexed && tex.palTex
        ? tex.packedIndexed
          ? 'blit-indexed-packed'
          : 'blit-indexed'
        : 'blit'
    if (this.glStateMode !== mode) {
      if (
        this.glStateMode !== 'blit' &&
        this.glStateMode !== 'blit-indexed' &&
        this.glStateMode !== 'blit-indexed-packed'
      ) {
        gl.disable(gl.DEPTH_TEST)
        gl.disable(gl.CULL_FACE)
        gl.disable(gl.BLEND)
        gl.depthMask(false)
        gl.bindVertexArray(this.skyVao)
      }
      gl.useProgram(
        mode === 'blit-indexed-packed'
          ? this.blitIndexedPackedProg
          : mode === 'blit-indexed'
            ? this.blitIndexedProg
            : this.blitProg,
      )
      this.glStateMode = mode
    }
    if (this.boundTex !== tex.glTex) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, tex.glTex)
      this.boundTex = tex.glTex
    }
    if (mode !== 'blit' && this.boundPalTex !== tex.palTex!) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, tex.palTex!)
      this.boundPalTex = tex.palTex!
      gl.activeTexture(gl.TEXTURE0)
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  render(frame: FramePacket, width: number, height: number, dpr: number, names?: ReadonlyMap<number, string>): ArrayBuffer[] {
    const recyclable: ArrayBuffer[] = []
    const gl = this.gl ?? this.ensureGl(!this.isInitialScreenQuad(frame))
    let hudSpriteIds: Set<number> | null = null
    if (frame.texOps.length && frame.hudOps.length) {
      for (let i = 0; i < frame.hudOps.length; i++) {
        const op = frame.hudOps[i]
        if (op.op === HUD_SPRITE) {
          hudSpriteIds ??= new Set()
          hudSpriteIds.add(op.texId)
        }
      }
    }
    const updatedTexIds = hudSpriteIds ? new Set<number>() : null
    if (frame.texOps.length) this.applyTexOps(frame.texOps, hudSpriteIds, updatedTexIds, recyclable)
    if (frame.meshOps.length) this.applyMeshOps(frame.meshOps, recyclable)
    if (!frame.scene) {
      if (frame.draws) recyclable.push(frame.draws)
      return recyclable
    }

    const screen = this.screenTexture(frame)
    const picture = screen?.tex
    const upscale = Boolean(picture && picture.width <= width * dpr && picture.height <= height * dpr)
    const pw = upscale ? picture!.width : Math.max(1, Math.round(width * dpr))
    const ph = upscale ? picture!.height : Math.max(1, Math.round(height * dpr))
    // Let the compositor scale pixel art once. Keep the HUD at device resolution.
    const style = (gl.canvas as HTMLCanvasElement).style
    const sampling = upscale ? 'pixelated' : ''
    if (style.imageRendering !== sampling) style.imageRendering = sampling
    if (gl.canvas.width !== pw || gl.canvas.height !== ph) {
      gl.canvas.width = pw
      gl.canvas.height = ph
      this.lastViewportW = 0
      this.lastViewportH = 0
    }
    if (this.lastViewportW !== pw || this.lastViewportH !== ph) {
      gl.viewport(0, 0, pw, ph)
      this.lastViewportW = pw
      this.lastViewportH = ph
    }

    if (screen?.fastBlit) {
      this.drawScreenBlit(gl, screen.tex)
    } else {
      this.drawScene(frame.scene, frame.draws, frame.drawsCount)
    }
    if (frame.draws) recyclable.push(frame.draws)
    const uBuf = frame.scene.uniforms?.buffer
    if (uBuf instanceof ArrayBuffer && uBuf.byteLength > 0) recyclable.push(uBuf)

    const hudNeedsPaint = this.hudNeedsPaint(frame.hudOps, width, height, dpr, names, updatedTexIds)
    // Worker replies arrive outside requestAnimationFrame. Submit the 3D
    // view before drawing the HUD, without waiting for the GPU to finish.
    if (document.pointerLockElement === gl.canvas) gl.flush()
    if (hudNeedsPaint) this.drawHud(frame.hudOps, width, height, dpr, names)
    return recyclable
  }

  private runScenePass(
    gl: WebGL2RenderingContext,
    list: number[],
    meshes: GpuMesh[],
    pass: 'opaque' | 'translucent' | 'overlay',
    u32: Uint32Array,
    f32: Float32Array,
    fogOn: boolean,
    fallbackTex: GpuTex,
    state: { vao: WebGLVertexArrayObject | null; cull: boolean | null; flags: number; tint: number },
  ) {
    const n = list.length
    if (!n) return
    if (pass === 'overlay') {
      gl.clear(gl.DEPTH_BUFFER_BIT)
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(true)
      gl.disable(gl.BLEND)
    } else if (pass === 'translucent') {
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(false)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    } else {
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(true)
      gl.disable(gl.BLEND)
    }

    const passFog = fogOn && pass !== 'overlay' ? 4 : 0
    for (let j = 0; j < n; j++) {
      const base = list[j] * 20
      const mesh = meshes[j]
      const dFlags = u32[base + 1]
      const tint = (u32[base + 2] || 0xffffffff) >>> 0
      const texOverride = u32[base + 3] & 0xffff

      const texId = texOverride || mesh.texId
      const tex = this.textures.get(texId) ?? fallbackTex
      if (tex.glTex !== this.boundTex) {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, tex.glTex)
        this.boundTex = tex.glTex
      }
      const indexed = Boolean(tex.indexed && tex.palTex)
      if (indexed && tex.palTex !== this.boundPalTex) {
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, tex.palTex!)
        this.boundPalTex = tex.palTex!
        gl.activeTexture(gl.TEXTURE0)
      }

      const cutout = (dFlags & DRAW_ALPHA_CUTOUT) !== 0 || (mesh.flags & MESH_ALPHA_CUTOUT) !== 0
      const unlit = (dFlags & DRAW_UNLIT) !== 0 || (mesh.flags & MESH_UNLIT) !== 0
      const doubleSided = (dFlags & DRAW_DOUBLE_SIDED) !== 0 || (mesh.flags & MESH_DOUBLE_SIDED) !== 0
      const lines = (dFlags & DRAW_LINES) !== 0 || (mesh.flags & MESH_LINES) !== 0

      const cull = !(doubleSided || lines)
      if (cull !== state.cull) {
        if (cull) {
          gl.enable(gl.CULL_FACE)
          gl.cullFace(gl.BACK)
        } else {
          gl.disable(gl.CULL_FACE)
        }
        state.cull = cull
      }

      const shaderFlags =
        (cutout ? 1 : 0) |
        (unlit ? 2 : 0) |
        passFog |
        (indexed ? 8 : 0) |
        (indexed && tex.packedIndexed ? 16 : 0)
      if (shaderFlags !== state.flags) {
        gl.uniform1i(this.uFlags, shaderFlags)
        state.flags = shaderFlags
      }
      if (tint !== state.tint) {
        gl.uniform4f(
          this.uTint,
          (tint & 0xff) * INV255,
          ((tint >>> 8) & 0xff) * INV255,
          ((tint >>> 16) & 0xff) * INV255,
          ((tint >>> 24) & 0xff) * INV255,
        )
        state.tint = tint
      }
      gl.uniformMatrix4fv(this.uModel, false, f32, base + 4, 16)

      if (mesh.vao !== state.vao) {
        gl.bindVertexArray(mesh.vao)
        state.vao = mesh.vao
      }
      const mode = lines ? gl.LINES : gl.TRIANGLES
      if (mesh.ibo && mesh.indexCount > 0) {
        gl.drawElements(mode, mesh.indexCount, gl.UNSIGNED_INT, 0)
      } else {
        gl.drawArrays(mode, 0, mesh.vertexCount)
      }
    }
  }

  protected drawScene(scene: SceneData, drawsBuf: ArrayBuffer | undefined, drawsCount: number) {
    const gl = this.gl!
    this.glStateMode = 'scene'
    const sh = scene.skyHorizon >>> 0
    const sa = ((sh >>> 24) & 0xff) * INV255
    gl.clearColor((sh & 0xff) * INV255, ((sh >>> 8) & 0xff) * INV255, ((sh >>> 16) & 0xff) * INV255, sa || 1)
    gl.depthMask(true)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

    if (scene.flags & 2) {
      const st = scene.skyTop >>> 0
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.CULL_FACE)
      gl.disable(gl.BLEND)
      gl.useProgram(this.skyProg)
      gl.uniform4f(
        this.uSkyTop,
        (st & 0xff) * INV255,
        ((st >>> 8) & 0xff) * INV255,
        ((st >>> 16) & 0xff) * INV255,
        ((st >>> 24) & 0xff) * INV255,
      )
      gl.uniform4f(
        this.uSkyHorizon,
        (sh & 0xff) * INV255,
        ((sh >>> 8) & 0xff) * INV255,
        ((sh >>> 16) & 0xff) * INV255,
        sa,
      )
      gl.bindVertexArray(this.skyVao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindVertexArray(null)
    }

    if (!drawsBuf || drawsCount === 0) {
      this.lastDraws = 0
      return
    }
    this.lastDraws = drawsCount

    const u32 = new Uint32Array(drawsBuf, 0, drawsCount * (DRAW_BYTES / 4))
    const f32 = new Float32Array(drawsBuf, 0, drawsCount * (DRAW_BYTES / 4))
    const fogOn = (scene.flags & 1) !== 0
    const sunLen = Math.hypot(scene.sunDir[0], scene.sunDir[1], scene.sunDir[2]) || 1
    const sc = scene.sunColor >>> 0
    const ac = scene.ambientColor >>> 0
    const fc = scene.fogColor >>> 0

    gl.useProgram(this.meshProg)
    gl.uniformMatrix4fv(this.uViewProj, false, scene.viewProj)
    gl.uniform3fv(this.uCameraPos, scene.cameraPos)
    gl.uniform3f(this.uSunDir, scene.sunDir[0] / sunLen, scene.sunDir[1] / sunLen, scene.sunDir[2] / sunLen)
    gl.uniform3f(this.uSunColor, (sc & 0xff) * INV255, ((sc >>> 8) & 0xff) * INV255, ((sc >>> 16) & 0xff) * INV255)
    gl.uniform3f(this.uAmbientColor, (ac & 0xff) * INV255, ((ac >>> 8) & 0xff) * INV255, ((ac >>> 16) & 0xff) * INV255)
    gl.uniform3f(this.uFogColor, (fc & 0xff) * INV255, ((fc >>> 8) & 0xff) * INV255, ((fc >>> 16) & 0xff) * INV255)
    gl.uniform2f(this.uFogRange, scene.fogNear, scene.fogFar)

    const opaque = this.opaquePass
    const opaqueMeshes = this.opaqueMeshes
    const translucent = this.translucentPass
    const translucentMeshes = this.translucentMeshes
    const overlay = this.overlayPass
    const overlayMeshes = this.overlayMeshes
    opaque.length = opaqueMeshes.length = 0
    translucent.length = translucentMeshes.length = 0
    overlay.length = overlayMeshes.length = 0

    for (let i = 0; i < drawsCount; i++) {
      const base = i * 20
      const mesh = this.meshes.get(u32[base])
      if (!mesh || mesh.vertexCount === 0) continue
      const dFlags = u32[base + 1]
      if (dFlags & DRAW_OVERLAY) {
        overlay.push(i)
        overlayMeshes.push(mesh)
      } else if ((dFlags & DRAW_TRANSLUCENT) || (mesh.flags & MESH_TRANSLUCENT)) {
        translucent.push(i)
        translucentMeshes.push(mesh)
      } else {
        opaque.push(i)
        opaqueMeshes.push(mesh)
      }
    }

    const fallbackTex = this.textures.get(0)!
    const state = { vao: null as WebGLVertexArrayObject | null, cull: null as boolean | null, flags: -1, tint: -1 }
    this.runScenePass(gl, opaque, opaqueMeshes, 'opaque', u32, f32, fogOn, fallbackTex, state)
    this.runScenePass(gl, translucent, translucentMeshes, 'translucent', u32, f32, fogOn, fallbackTex, state)
    this.runScenePass(gl, overlay, overlayMeshes, 'overlay', u32, f32, fogOn, fallbackTex, state)
    opaqueMeshes.length = translucentMeshes.length = overlayMeshes.length = 0
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  private hudNeedsPaint(
    ops: HudCommand[],
    width: number,
    height: number,
    dpr: number,
    names: ReadonlyMap<number, string> | undefined,
    updatedTexIds: Set<number> | null,
  ): boolean {
    if (!ops.length) return this.hudDirty || !this.hudHidden
    const ctx = this.hud
    if (this.hudHidden) return true
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    if (ctx.canvas.width !== pw || ctx.canvas.height !== ph) return true
    if (ctx.fillText !== this.nativeFillText) return true
    if (
      width !== this.lastHudW ||
      height !== this.lastHudH ||
      dpr !== this.lastHudDpr ||
      names !== this.lastHudNames
    ) {
      return true
    }
    if (updatedTexIds && updatedTexIds.size > 0) {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]
        if (op.op === HUD_SPRITE && updatedTexIds.has(op.texId)) return true
      }
    }
    return !hudCommandsEqual(ops, this.lastHudOps)
  }

  private drawHud(ops: HudCommand[], width: number, height: number, dpr: number, names?: ReadonlyMap<number, string>) {
    const ctx = this.hud
    if (!ops.length) {
      this.lastHudOps = []
      if (this.hudDirty) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, width, height)
        this.hudDirty = false
      }
      if (!this.hudHidden) {
        ctx.canvas.style.display = 'none'
        this.hudHidden = true
      }
      return
    }
    if (this.hudHidden) {
      ctx.canvas.style.display = ''
      this.hudHidden = false
    }
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    const resized = ctx.canvas.width !== pw || ctx.canvas.height !== ph
    if (resized) {
      ctx.canvas.width = pw
      ctx.canvas.height = ph
      this.hudDirty = false
    }
    this.lastHudW = width
    this.lastHudH = height
    this.lastHudDpr = dpr
    this.lastHudNames = names
    this.lastHudOps = ops
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    this.hudDirty = true

    ctx.imageSmoothingEnabled = false
    ctx.textBaseline = 'top'
    let lastFill = ''
    let lastFont = ''
    let lastAlign = ''
    let clipped = false
    for (const op of ops) {
      if (op.op === HUD_CLIP) {
        if (clipped) {
          ctx.restore()
          clipped = false
          ctx.imageSmoothingEnabled = false
          ctx.textBaseline = 'top'
          lastFill = ''
          lastFont = ''
          lastAlign = ''
        }
        if (op.w > 0 && op.h > 0) {
          ctx.save()
          ctx.beginPath()
          ctx.rect(op.x, op.y, op.w, op.h)
          ctx.clip()
          clipped = true
        }
        continue
      }
      if (op.op === HUD_RECT) {
        const fill = cssRgba(op.rgba)
        if (fill !== lastFill) {
          ctx.fillStyle = fill
          lastFill = fill
        }
        ctx.fillRect(op.x, op.y, op.w, op.h)
      } else if (op.op === HUD_SPRITE) {
        const tex = this.textures.get(op.texId)
        if (!tex) continue
        tex.usedAsHudSprite = true
        if (!tex.canvas && tex.rawRgba) {
          const canvas = document.createElement('canvas')
          canvas.width = tex.width
          canvas.height = tex.height
          const c2d = canvas.getContext('2d')
          if (c2d) {
            const pixels = tex.indexed
              ? expandIndexedRgba(tex.rawRgba, tex.width, tex.height)
              : new Uint8ClampedArray(tex.rawRgba)
            c2d.putImageData(new ImageData(pixels, tex.width, tex.height), 0, 0)
          }
          tex.canvas = canvas
        }
        if (!tex.canvas) continue
        const sx = op.u0 * tex.width
        const sy = op.v0 * tex.height
        const sw = Math.max(1, (op.u1 - op.u0) * tex.width)
        const sh = Math.max(1, (op.v1 - op.v0) * tex.height)
        const alpha = ((op.rgba >>> 24) & 0xff) * INV255
        if (alpha < 1) ctx.globalAlpha = alpha
        ctx.drawImage(tex.canvas, sx, sy, sw, sh, op.x, op.y, op.w, op.h)
        if (alpha < 1) ctx.globalAlpha = 1
      } else if (op.op === HUD_TEXT) {
        const resolved = resolveHudText(op.text, op.flags, names)
        const weight = op.flags & 1 ? '650' : '500'
        const size = Math.max(8, Math.min(96, op.size || 14))
        const font = `${weight} ${size}px 'Outfit Variable', system-ui, sans-serif`
        if (font !== lastFont) {
          ctx.font = font
          lastFont = font
        }
        const align: CanvasTextAlign = op.align === 1 ? 'center' : op.align === 2 ? 'right' : 'left'
        if (align !== lastAlign) {
          ctx.textAlign = align
          lastAlign = align
        }
        const maxWidth = resolved.peerReplaced ? size * 9 : undefined
        if (op.flags & 2) {
          if (lastFill !== 'rgba(0,0,0,0.65)') {
            ctx.fillStyle = 'rgba(0,0,0,0.65)'
            lastFill = 'rgba(0,0,0,0.65)'
          }
          ctx.fillText(resolved.text, op.x + 1.5, op.y + 1.5, maxWidth)
        }
        const fill = cssRgba(op.rgba)
        if (fill !== lastFill) {
          ctx.fillStyle = fill
          lastFill = fill
        }
        ctx.fillText(resolved.text, op.x, op.y, maxWidth)
      }
    }
    if (clipped) ctx.restore()
  }

  dispose() {
    const gl = this.gl
    if (!gl) return
    for (const m of this.meshes.values()) {
      gl.deleteVertexArray(m.vao)
      gl.deleteBuffer(m.vbo)
      if (m.ibo) gl.deleteBuffer(m.ibo)
    }
    this.meshes.clear()
    for (const t of this.textures.values()) {
      gl.deleteTexture(t.glTex)
      if (t.palTex) gl.deleteTexture(t.palTex)
      if (t.canvas && 'close' in t.canvas) t.canvas.close()
    }
    this.textures.clear()
    gl.deleteVertexArray(this.skyVao)
    gl.deleteProgram(this.skyProg)
    gl.deleteProgram(this.blitProg)
    gl.deleteProgram(this.blitIndexedProg)
    gl.deleteProgram(this.blitIndexedPackedProg)
    gl.deleteProgram(this.meshProg)
    this.gl = null
    this.boundTex = null
    this.boundPalTex = null
    this.glStateMode = 'none'
  }
}
