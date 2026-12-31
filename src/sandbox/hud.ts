import {
  HUD_CLIP,
  HUD_RECT,
  HUD_SPRITE,
  HUD_TEXT,
  TEX_INDEXED,
  TEX_MIPMAP,
  TEX_NEAREST,
  resolveHudText,
  type HudCommand,
} from './abi.ts'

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

function expandIndexedRgba(data: Uint8Array, width: number, height: number, out?: Uint8ClampedArray<ArrayBuffer>): Uint8ClampedArray<ArrayBuffer> {
  const count = width * height
  const dst = out && out.length === count * 4 ? out : new Uint8ClampedArray(count * 4)
  for (let i = 0; i < count; i++) {
    const p = data[1024 + i] << 2
    const d = i << 2
    dst[d] = data[p]
    dst[d + 1] = data[p + 1]
    dst[d + 2] = data[p + 2]
    dst[d + 3] = data[p + 3]
  }
  return dst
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

type SpriteEntry = {
  width: number
  height: number
  indexed: boolean
  nearest: boolean
  usedAsHudSprite: boolean
  rawRgba?: Uint8Array
  canvas?: HTMLCanvasElement | ImageBitmap
  c2d?: CanvasRenderingContext2D | null
  imgData?: ImageData
}

function isImageBitmap(src: HTMLCanvasElement | ImageBitmap | undefined): src is ImageBitmap {
  return Boolean(src && 'close' in src)
}

function blitRawToSprite(entry: SpriteEntry, rgba: Uint8Array) {
  let canvas = entry.canvas
  let c2d = entry.c2d
  if (!canvas || isImageBitmap(canvas) || canvas.width !== entry.width || canvas.height !== entry.height) {
    if (isImageBitmap(canvas)) canvas.close()
    canvas = document.createElement('canvas')
    canvas.width = entry.width
    canvas.height = entry.height
    c2d = canvas.getContext('2d')
    entry.canvas = canvas
    entry.c2d = c2d
    entry.imgData = undefined
  }
  if (!c2d) return
  let imgData = entry.imgData
  if (!imgData || imgData.width !== entry.width || imgData.height !== entry.height) {
    imgData = c2d.createImageData(entry.width, entry.height)
    entry.imgData = imgData
  }
  if (entry.indexed) {
    expandIndexedRgba(rgba, entry.width, entry.height, imgData.data as Uint8ClampedArray<ArrayBuffer>)
  } else {
    imgData.data.set(rgba.subarray(0, imgData.data.length))
  }
  c2d.putImageData(imgData, 0, 0)
}

export class HudLayer {
  private ctx: CanvasRenderingContext2D
  private nativeFillText: CanvasRenderingContext2D['fillText']
  private dirty = false
  private hidden = true
  private lastOps: HudCommand[] = []
  private lastW = 0
  private lastH = 0
  private lastDpr = 0
  private lastNames?: ReadonlyMap<number, string>
  private sprites = new Map<number, SpriteEntry>()

  constructor(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('Canvas 2D is unavailable.')
    this.ctx = ctx
    this.nativeFillText = ctx.fillText
    canvas.style.display = 'none'
  }

  get currentOps(): HudCommand[] {
    return this.lastOps
  }

  setImage(slot: number, bitmap: ImageBitmap) {
    const prev = this.sprites.get(slot)
    if (prev && isImageBitmap(prev.canvas) && prev.canvas !== bitmap) prev.canvas.close()
    this.sprites.set(slot, {
      width: bitmap.width,
      height: bitmap.height,
      indexed: false,
      nearest: false,
      usedAsHudSprite: Boolean(prev?.usedAsHudSprite),
      canvas: bitmap,
    })
  }

  delete(slot: number) {
    const existing = this.sprites.get(slot)
    if (!existing) return
    if (isImageBitmap(existing.canvas)) existing.canvas.close()
    this.sprites.delete(slot)
  }

  /** The decoded pictures of the game's own files, by slot. */
  *bitmaps(): Iterable<[number, ImageBitmap]> {
    for (const [slot, sprite] of this.sprites) if (isImageBitmap(sprite.canvas)) yield [slot, sprite.canvas]
  }

  /**
   * Track a raw texture for potential `HUD_SPRITE` rendering.
   * Returns `true` when `rgba`'s backing buffer can be recycled immediately.
   */
  setRaw(
    slot: number,
    width: number,
    height: number,
    flags: number,
    rgba: Uint8Array,
    neededByHudSprite: boolean,
  ): boolean {
    if (slot === 0) return false
    const nearest = (flags & TEX_NEAREST) !== 0
    const indexed = (flags & TEX_INDEXED) !== 0
    const mipmap = (flags & TEX_MIPMAP) !== 0
    const existing = this.sprites.get(slot)
    const used = Boolean(existing?.usedAsHudSprite || neededByHudSprite)

    // 3D mipmapped textures not referenced by HUD_SPRITE never pin JS RAM.
    if (!used && mipmap) {
      if (existing) {
        if (isImageBitmap(existing.canvas)) existing.canvas.close()
        this.sprites.delete(slot)
      }
      return true
    }

    if (used) {
      const entry: SpriteEntry = existing ?? {
        width,
        height,
        indexed,
        nearest,
        usedAsHudSprite: true,
      }
      entry.width = width
      entry.height = height
      entry.indexed = indexed
      entry.nearest = nearest
      entry.usedAsHudSprite = true
      entry.rawRgba = undefined
      blitRawToSprite(entry, rgba)
      this.sprites.set(slot, entry)
      // Pixels have been copied to the reusable sprite canvas: recycle source buffer immediately.
      return true
    }

    // Non-mipmapped texture uploaded before any HUD_SPRITE reference: keep lazily until drawn once.
    if (existing && isImageBitmap(existing.canvas)) existing.canvas.close()
    this.sprites.set(slot, {
      width,
      height,
      indexed,
      nearest,
      usedAsHudSprite: false,
      rawRgba: rgba,
    })
    return false
  }

  collectSpriteIds(ops: HudCommand[]): Set<number> | null {
    let ids: Set<number> | null = null
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      if (op.op === HUD_SPRITE) {
        ids ??= new Set()
        ids.add(op.texId)
      }
    }
    return ids
  }

  needsPaint(
    ops: HudCommand[],
    width: number,
    height: number,
    dpr: number,
    names: ReadonlyMap<number, string> | undefined,
    updatedTexIds: Set<number> | null,
    unchanged = false,
  ): boolean {
    if (!ops.length) return this.dirty || !this.hidden
    const ctx = this.ctx
    if (this.hidden) return true
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    if (ctx.canvas.width !== pw || ctx.canvas.height !== ph) return true
    if (ctx.fillText !== this.nativeFillText) return true
    if (width !== this.lastW || height !== this.lastH || dpr !== this.lastDpr || names !== this.lastNames) {
      return true
    }
    if (updatedTexIds && updatedTexIds.size > 0) {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]
        if (op.op === HUD_SPRITE && updatedTexIds.has(op.texId)) return true
      }
    }
    if (unchanged) return false
    return !hudCommandsEqual(ops, this.lastOps)
  }

  render(
    ops: HudCommand[],
    width: number,
    height: number,
    dpr: number,
    names?: ReadonlyMap<number, string>,
    updatedTexIds: Set<number> | null = null,
    unchanged = false,
  ) {
    const effectiveOps = unchanged ? this.lastOps : ops
    if (!this.needsPaint(effectiveOps, width, height, dpr, names, updatedTexIds, unchanged)) return
    this.draw(effectiveOps, width, height, dpr, names)
  }

  private draw(ops: HudCommand[], width: number, height: number, dpr: number, names?: ReadonlyMap<number, string>) {
    const ctx = this.ctx
    if (!ops.length) {
      this.lastOps = []
      if (this.dirty) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, width, height)
        this.dirty = false
      }
      if (!this.hidden) {
        ctx.canvas.style.display = 'none'
        this.hidden = true
      }
      return
    }
    if (this.hidden) {
      ctx.canvas.style.display = ''
      this.hidden = false
    }
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    if (ctx.canvas.width !== pw || ctx.canvas.height !== ph) {
      ctx.canvas.width = pw
      ctx.canvas.height = ph
      this.dirty = false
    }
    this.lastW = width
    this.lastH = height
    this.lastDpr = dpr
    this.lastNames = names
    this.lastOps = ops
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    this.dirty = true

    let lastSmooth = false
    ctx.imageSmoothingEnabled = false
    ctx.textBaseline = 'top'
    let lastFill = ''
    let lastFont = ''
    let lastAlign = ''
    let clipped = false
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      if (op.op === HUD_CLIP) {
        if (clipped) {
          ctx.restore()
          clipped = false
          lastSmooth = false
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
        const sprite = this.sprites.get(op.texId)
        if (!sprite) continue
        sprite.usedAsHudSprite = true
        if (!sprite.canvas && sprite.rawRgba) {
          blitRawToSprite(sprite, sprite.rawRgba)
          sprite.rawRgba = undefined
        }
        if (!sprite.canvas) continue
        const sx = op.u0 * sprite.width
        const sy = op.v0 * sprite.height
        const sw = Math.max(1, (op.u1 - op.u0) * sprite.width)
        const sh = Math.max(1, (op.v1 - op.v0) * sprite.height)
        const smooth = !sprite.nearest
        if (smooth !== lastSmooth) {
          ctx.imageSmoothingEnabled = smooth
          if (smooth) ctx.imageSmoothingQuality = 'high'
          lastSmooth = smooth
        }
        const alpha = ((op.rgba >>> 24) & 0xff) * INV255
        if (alpha < 1) ctx.globalAlpha = alpha
        ctx.drawImage(sprite.canvas, sx, sy, sw, sh, op.x, op.y, op.w, op.h)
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
    for (const s of this.sprites.values()) {
      if (isImageBitmap(s.canvas)) s.canvas.close()
    }
    this.sprites.clear()
  }
}
