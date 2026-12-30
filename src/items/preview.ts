// Draw the actual converted mesh. The canvas is demand-driven and has no
// idle animation loop, texture loaders or third-party shaders.
export function preview(canvas: HTMLCanvasElement, value: { mesh: Uint8Array; angle?: number }) {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: true })
  if (!gl) {
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.fillStyle = 'white'
      ctx.font = '22px sans-serif'
      ctx.fillText('Preview needs WebGL 2', 75, 200)
    }
    return
  }
  const program = gl.createProgram()!
  for (const [type, source] of [
    [
      gl.VERTEX_SHADER,
      `#version 300 es
      layout(location=0) in vec3 point;
      layout(location=1) in vec3 normal;
      layout(location=2) in vec3 color;
      uniform float angle, tilt, radius, middle;
      out vec3 tint;
      void main() {
        float c=cos(angle), s=sin(angle);
        mat3 turn=mat3(c,0.,-s, 0.,1.,0., s,0.,c);
        vec3 p=turn*(point-vec3(0.,middle,0.))*(0.91/radius);
        float a=cos(tilt), b=sin(tilt);
        gl_Position=vec4(p.x,p.y*a-p.z*b,-p.z*a-p.y*b,1.);
        float light=max(0.,dot(normalize(turn*normal),normalize(vec3(-.5,1.,.6))));
        tint=color*(.63+.48*light);
      }`,
    ],
    [
      gl.FRAGMENT_SHADER,
      `#version 300 es
      precision mediump float;
      in vec3 tint;
      out vec4 pixel;
      void main() { pixel=vec4(tint,1.); }`,
    ],
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  gl.useProgram(program)
  gl.enable(gl.DEPTH_TEST)
  const vertices = gl.createBuffer(),
    indices = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0)
  gl.vertexAttribPointer(1, 3, gl.BYTE, true, 20, 12)
  gl.vertexAttribPointer(2, 3, gl.UNSIGNED_BYTE, true, 20, 15)
  for (let i = 0; i < 3; i++) gl.enableVertexAttribArray(i)
  const uMiddle = gl.getUniformLocation(program, 'middle')
  const uRadius = gl.getUniformLocation(program, 'radius')
  const uAngle = gl.getUniformLocation(program, 'angle')
  let current: Uint8Array,
    count = 0,
    padded = new Uint8Array(0),
    vCap = 0,
    iCap = 0
  const uTilt = gl.getUniformLocation(program, 'tilt')
  let angle = -0.5, tilt = 0.28
  function update(next: typeof value) {
    stop()
    value = next
    angle = value.angle ?? -0.5
    tilt = 0.28
    const { mesh } = value
    if (!gl) return
    if (mesh !== current) {
      current = mesh
      const view = new DataView(mesh.buffer, mesh.byteOffset, mesh.length)
      const n = view.getUint16(8, true),
        rich = mesh[3] === 0x33,
        offset = rich ? 18 + mesh[15] : 15 + mesh[14]
      count = view.getUint32(10, true)
      const vBytes = n * 20
      if (padded.length < vBytes || padded.length > Math.max(65536, vBytes * 4)) {
        padded = new Uint8Array(vBytes)
      }
      let height = 0,
        radiusSq = 0
      for (let i = 0; i < n; i++) {
        const p = offset + i * 18
        padded.set(mesh.subarray(p, p + 18), i * 20)
        const y = view.getFloat32(p + 4, true)
        if (y > height) height = y
      }
      const halfH = height * 0.5
      for (let i = 0; i < n; i++) {
        const p = offset + i * 18
        const x = view.getFloat32(p, true)
        const y = view.getFloat32(p + 4, true) - halfH
        const z = view.getFloat32(p + 8, true)
        const d2 = x * x + y * y + z * z
        if (d2 > radiusSq) radiusSq = d2
      }
      const vSlice = padded.subarray(0, vBytes)
      if (vBytes <= vCap && vCap <= Math.max(65536, vBytes * 4)) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, vSlice)
      } else {
        vCap = vBytes
        gl.bufferData(gl.ARRAY_BUFFER, vSlice, gl.DYNAMIC_DRAW)
      }
      // UVs, tangents and skin weights lie between the vertices and the triangles of an IMD3 mesh.
      const flags = rich ? mesh[14] : 0
      const extra = (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 8 : 0)
      const iStart = offset + n * (18 + extra)
      const iSlice = mesh.subarray(iStart, iStart + count * 2)
      if (iSlice.byteLength <= iCap && iCap <= Math.max(65536, iSlice.byteLength * 4)) {
        gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, iSlice)
      } else {
        iCap = iSlice.byteLength
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, iSlice, gl.DYNAMIC_DRAW)
      }
      gl.uniform1f(uMiddle, halfH)
      gl.uniform1f(uRadius, Math.sqrt(radiusSq))
    }
    draw()
  }
  function draw() {
    if (!gl) return
    gl.uniform1f(uTilt, tilt)
    gl.uniform1f(uAngle, angle)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0)
  }
  // Direct manipulation with a short, time-based glide. Rendering sleeps
  // completely while idle, including when a pointer stops before release.
  const events = new AbortController()
  const options = { signal: events.signal }
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  let pointer: number | undefined
  let x = 0, y = 0, last = 0, vx = 0, vy = 0, animation = 0

  function stop() {
    cancelAnimationFrame(animation)
    vx = vy = animation = 0
  }

  function turn(dx: number, dy: number) {
    angle = (angle + dx) % (2 * Math.PI)
    const next = tilt + dy
    tilt = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, next))
    if (tilt !== next) vy = 0
    draw()
  }

  function glide(now: number) {
    const dt = Math.max(0, now - last)
    last = now
    if (motion.matches || dt > 120 || document.hidden) return stop()
    const decay = Math.exp(-dt / 180)
    turn(vx * 180 * (1 - decay), vy * 180 * (1 - decay))
    vx *= decay
    vy *= decay
    if (Math.hypot(vx, vy) > 0.00008) animation = requestAnimationFrame(glide)
  }

  canvas.tabIndex = 0
  canvas.addEventListener('pointerdown', e => {
    if (pointer !== undefined || e.button !== 0 || !e.isPrimary) return
    stop()
    pointer = e.pointerId
    canvas.setPointerCapture(pointer)
    x = e.clientX
    y = e.clientY
    last = e.timeStamp
  }, options)
  canvas.addEventListener('pointermove', e => {
    if (pointer !== e.pointerId) return
    const scale = Math.PI * 1.4 / Math.max(1, canvas.clientWidth)
    const dx = (e.clientX - x) * scale
    const dy = (e.clientY - y) * scale
    const dt = Math.max(5, e.timeStamp - last)
    const rate = (v: number, distance: number) =>
      Math.max(-0.012, Math.min(0.012, (dt < 70 ? v * 0.4 : 0) + 0.6 * distance / dt))
    vx = rate(vx, dx)
    vy = rate(vy, dy)
    x = e.clientX
    y = e.clientY
    last = e.timeStamp
    turn(dx, dy)
  }, options)
  canvas.addEventListener('pointerup', e => {
    if (pointer !== e.pointerId) return
    pointer = undefined
    if (e.timeStamp - last > 70 || motion.matches || Math.hypot(vx, vy) < 0.00008) return stop()
    last = performance.now()
    animation = requestAnimationFrame(glide)
  }, options)
  function cancel(e: PointerEvent) {
    if (pointer !== e.pointerId) return
    pointer = undefined
    stop()
  }
  canvas.addEventListener('pointercancel', cancel, options)
  canvas.addEventListener('lostpointercapture', cancel, options)
  canvas.addEventListener('keydown', e => {
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
    if (!dx && !dy && e.key !== 'Home') return
    e.preventDefault()
    stop()
    if (e.key === 'Home') update(value)
    else turn(dx * Math.PI / 12, dy * Math.PI / 12)
  }, options)
  update(value)
  return {
    update,
    destroy() {
      stop()
      events.abort()
      gl.deleteProgram(program)
      gl.deleteBuffer(vertices)
      gl.deleteBuffer(indices)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}

// Inspect the dimensions before decoding an untrusted full-resolution render.
// Only single-frame PNG and simple VP8/VP8L WebP headers qualify for preview.
export function renderSize(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  if (bytes.length < 30) return
  const word = (at: number) => view.getUint32(at)
  let width: number, height: number
  if (word(0) === 0x89504e47 && word(4) === 0x0d0a1a0a && word(8) === 13 && word(12) === 0x49484452) {
    width = word(16)
    height = word(20)
  } else if (word(0) === 0x52494646 && word(8) === 0x57454250) {
    if (word(12) === 0x5650384c && bytes[20] === 47) {
      const flags = view.getUint32(21, true)
      width = 1 + (flags & 16383)
      height = 1 + ((flags >>> 14) & 16383)
    } else if (word(12) === 0x56503820 && (word(22) & 0xffffff) === 0x9d012a) {
      width = view.getUint16(26, true) & 16383
      height = view.getUint16(28, true) & 16383
    } else return
  } else return
  if (width && height && width <= 4096 && height <= 4096) return { width, height }
}

export function paintRender(canvas: HTMLCanvasElement, bytes: Uint8Array) {
  let alive = true
  void createImageBitmap(new Blob([new Uint8Array(bytes)]))
    .then((bitmap) => {
      if (alive) canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      bitmap.close()
    })
    .catch(() => {
      canvas.hidden = true
    })
  return {
    destroy: () => {
      alive = false
    },
  }
}
