// Fixed, same-origin inputs. Worlds can select a finish, never a texture URL.
// Each layer's following layer contains the OpenGL tangent-space normal map.
declare const __MATERIALS_NHASH__: string
type Loader = (name: string) => Promise<ImageBitmap>
const layers = [
  'plastered_wall',
  'old_planks_02',
  'clay_roof_tiles',
  'stone_brick_wall_001',
  'cobblestone_floor_001',
  'aerial_grass_rock',
]
const size = 512

export class Materials {
  private maps: WebGLTexture
  private sky: WebGLTexture
  private ridge: WebGLTexture
  private controller = new AbortController()
  private started = false
  private closed = false
  loaded = 0
  skyline = false
  hills = false
  constructor(private gl: WebGL2RenderingContext) {
    // All samplers need complete bindings even while the player is in orbit.
    this.maps = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE4)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.maps)
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    this.sky = this.placeholder(gl.TEXTURE1)
    this.ridge = this.placeholder(gl.TEXTURE5)
  }
  private placeholder(unit: number) {
    const gl = this.gl,
      texture = gl.createTexture()!
    gl.activeTexture(unit)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  }
  private async panorama(load: Loader, name: string, texture: WebGLTexture, unit: number) {
    const image = await load(name).catch(() => null)
    if (!image) return false
    try {
      if (this.closed) return false
      const gl = this.gl
      const small = gl.canvas.width < 1100 || gl.getParameter(gl.MAX_TEXTURE_SIZE) < image.width
      let data: TexImageSource = image
      if (small) {
        const scaled = document.createElement('canvas')
        scaled.width = image.width / 2
        scaled.height = image.height / 2
        const ctx = scaled.getContext('2d')
        if (!ctx) return false
        ctx.drawImage(image, 0, 0, scaled.width, scaled.height)
        data = scaled
      }
      gl.activeTexture(unit)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data)
      gl.generateMipmap(gl.TEXTURE_2D)
      return true
    } finally {
      image.close()
    }
  }
  land() {
    if (this.started) return
    this.started = true
    const signal = this.controller.signal
    // Limit stalls on a missing block without delaying movement or world entry.
    const deadline = window.setTimeout(() => this.controller.abort(), 15000)
    void import('./pack')
      .then((module) => module.openMaterials(__MATERIALS_NHASH__, signal))
      .then(
        (load) => {
          if (!this.closed) return this.upload(load)
        },
        () => {
          /* Offline or invalid directory. Keep vertex colours. */
        },
      )
      .finally(() => window.clearTimeout(deadline))
  }
  private upload(load: Loader) {
    const gl = this.gl
    // Keep procedural colours on a failed decode. Don't block the first frame.
    const sky = this.panorama(load, 'kloofendal_38d_partly_cloudy_puresky', this.sky, gl.TEXTURE1).then(
      (ok) => {
        this.skyline = ok
      },
    )
    const ridge = this.panorama(load, 'alps_field', this.ridge, gl.TEXTURE5).then((ok) => {
      this.hills = ok
    })
    const surfaces = Promise.all(
      layers.map((name) =>
        Promise.all([load(name + '_diff').catch(() => null), load(name + '_nor_gl').catch(() => null)]),
      ),
    ).then((pairs) => {
      try {
        if (this.closed || !pairs.some(([base, normal]) => base && normal)) return
        gl.activeTexture(gl.TEXTURE4)
        const target = gl.TEXTURE_2D_ARRAY
        gl.bindTexture(target, this.maps)
        gl.texImage3D(target, 0, gl.RGBA8, size, size, pairs.length * 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        for (const [i, pair] of pairs.entries()) {
          if (!pair.every((image) => image?.width === size && image?.height === size)) continue
          for (const [j, image] of pair.entries())
            gl.texSubImage3D(target, 0, 0, 0, i * 2 + j, size, size, 1, gl.RGBA, gl.UNSIGNED_BYTE, image!)
          this.loaded |= 1 << i
        }
        gl.generateMipmap(target)
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        const ext = gl.getExtension('EXT_texture_filter_anisotropic')
        if (ext)
          gl.texParameterf(
            target,
            ext.TEXTURE_MAX_ANISOTROPY_EXT,
            Math.min(4, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)),
          )
      } finally {
        for (const image of pairs.flat()) image?.close()
      }
    })
    return Promise.all([sky, ridge, surfaces])
  }
  dispose() {
    this.closed = true
    this.controller.abort()
    this.gl.deleteTexture(this.maps)
    this.gl.deleteTexture(this.sky)
    this.gl.deleteTexture(this.ridge)
  }
}
