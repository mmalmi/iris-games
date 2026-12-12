import { clamp, camera, cross, dot, len, matrix, norm, random, sub, tau, type V } from './math'
import { mapRadius as R } from './catalog'
import type { Mesh } from './mesh'

const vertex = `#version 300 es
uniform mat4 view,model;
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 albedo;
layout(location=3) in float kind;
out vec3 pos,N,color;
out float effect;
void main(){
  vec4 p=model*vec4(position,1.);
  gl_Position=view*p;
  pos=p.xyz;
  N=normalize(mat3(model)*normal);
  color=albedo;
  effect=kind;
}`
const fragment = `#version 300 es
precision highp float;
uniform vec3 eye,air,sun,tint,haze;
uniform float night,land;
in vec3 pos,N,color;
in float effect;
uniform bool shadowPass;
out vec4 frag;
void main(){
  if(shadowPass) {frag=vec4(color,max(0.,-effect)*(1.-land*smoothstep(29.,90.,length(eye-pos))));return;}
  vec3 n=normalize(N);
  vec3 v=normalize(eye-pos);
  vec3 base=color*tint;
  float day=clamp(.24+.87*dot(n,sun),0.,1.);
  vec3 light=mix(vec3(.33,.38,.55),vec3(1.11,1.08,1.01),day);
  light=mix(light,vec3(.47,.52,.76)+day*.24,night);
  vec3 c=base*light;
  vec3 radial=normalize(pos);
  if(land>.99){
    float dist=length(eye-pos);
    if(dist<1.6)discard;
    c*=.97;
    c=mix(c,haze,smoothstep(29.,90.,dist));
  } else if(length(pos)<55.){
    float facing=clamp(dot(radial,v),0.,1.);
    float rim=pow(1.-facing,3.)*(1.-land);
    c+=rim*air*.47;
    c+=.04*vec3(.64,.8,1.)*max(0.,dot(n,radial));
    c=mix(c,air*.87,land*.6*smoothstep(9.,37.,length(eye-pos)));
  }
  frag=vec4(mix(c,base,effect),1.);
}`
const skyVertex = `#version 300 es
out vec2 uv;
void main(){
 uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
 gl_Position=vec4(uv*2.-1.,1.,1.);
}`
const skyFragment = `#version 300 es
precision highp float;
uniform vec3 air,horizon,zenith;
uniform vec2 size,center,shift;
uniform float radius,land,night,slope;
uniform sampler2D stars;
in vec2 uv;
out vec4 frag;
void main(){
 vec2 u=(uv-.5)*size/size.y;
 float d=length(u-center);
 vec3 c=texture(stars, (uv-.5)*size/max(size.x,size.y)+.5+shift).rgb;
 float outer=max(0.,d-radius);
 float halo=.23*exp(-outer*11.)+.53*exp(-outer*85.);
 c+=air*halo*(1.-land);
 vec3 atmosphere=mix(horizon,zenith,smoothstep(.40+slope,1.04+slope*.6,uv.y));
 c=mix(c,atmosphere+night*c*.8,land);
 frag=vec4(c,1.);
}`

// Paint the star field once, rather than evaluating noise per pixel per frame.
function starTexture() {
  const size = 2048,
    c = document.createElement('canvas'),
    roll = random(3367)
  c.width = c.height = size
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#070921'
  ctx.fillRect(0, 0, size, size)
  ctx.globalCompositeOperation = 'lighter'
  function haze(x: number, y: number, r: number, color: string, strength: number) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, color)
    g.addColorStop(1, 'transparent')
    ctx.fillStyle = g
    ctx.globalAlpha = strength
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r)
  }
  haze(1340, 1260, 810, '#234882', 0.49)
  haze(600, 930, 1050, '#39275f', 0.42)
  for (let i = 0; i < 3300; i++) {
    const x = roll() * size,
      y = (440 + x * 0.48 + Math.sin(x * 0.007) * 52 + 350 * (roll() + roll() + roll() - 1.5) + size) % size
    haze(x, y, 5 + Math.pow(roll(), 2) * 186, roll() < 0.38 ? '#48318b' : '#12488a', 0.0007 + roll() * 0.016)
  }
  for (let i = 0; i < 4650; i++) {
    const x = roll() * size,
      y = roll() * size,
      s = 0.29 + 1.23 * Math.pow(roll(), 5),
      v = roll()
    if (v > 0.987) {
      haze(x, y, 16, '#94baff', 0.5)
      ctx.globalAlpha = 0.7
      ctx.fillStyle = '#c9dfff'
      ctx.fillRect(x - 0.54, y - 6, 1.08, 12)
      ctx.fillRect(x - 5, y - 0.54, 10, 1.08)
    }
    ctx.globalAlpha = 0.25 + 0.75 * v
    ctx.fillStyle = v > 0.86 ? '#fff5d9' : '#c3d6ff'
    ctx.beginPath()
    ctx.arc(x, y, s, 0, tau)
    ctx.fill()
  }
  return c
}

function program(gl: WebGL2RenderingContext, v: string, f: string) {
  const prog = gl.createProgram()!
  for (const [type, src] of [
    [gl.VERTEX_SHADER, v],
    [gl.FRAGMENT_SHADER, f],
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader)!)
    gl.attachShader(prog, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog)!)
  const uniforms = new Map<string, WebGLUniformLocation>()
  for (let i = 0; i < gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i++) {
    const name = gl.getActiveUniform(prog, i)!.name
    uniforms.set(name, gl.getUniformLocation(prog, name)!)
  }
  return { prog, loc: (key: string) => uniforms.get(key)! }
}
export type Shape = { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; count: number }
const white: V = [1, 1, 1],
  id = matrix()
export class Renderer {
  private gl: WebGL2RenderingContext
  private sky
  private solid
  private texture: WebGLTexture
  private buffers = new Set<Shape>()
  private view = id
  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'low-power' })
    if (!gl) throw new Error('Enable WebGL 2 to explore these planets.')
    this.gl = gl
    this.sky = program(gl, skyVertex, skyFragment)
    this.solid = program(gl, vertex, fragment)
    this.texture = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, starTexture())
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
  }
  upload(mesh: Mesh): Shape {
    const gl = this.gl,
      vao = gl.createVertexArray()!,
      buffer = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.data), gl.STATIC_DRAW)
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, i === 3 ? 1 : 3, gl.FLOAT, false, 40, i * 12)
    }
    const shape = { vao, buffer, count: mesh.data.length / 10 }
    this.buffers.add(shape)
    return shape
  }
  discard(s: Shape) {
    this.gl.deleteBuffer(s.buffer)
    this.gl.deleteVertexArray(s.vao)
    this.buffers.delete(s)
  }
  dispose() {
    this.buffers.forEach((b) => this.discard(b))
    this.gl.deleteTexture(this.texture)
    for (const s of [this.sky, this.solid]) this.gl.deleteProgram(s.prog)
  }
  begin(eye: V, target: V, up: V, fov: number, air: V, sky: string, land: number, shift: number) {
    const c = this.canvas,
      gl = this.gl
    const scale = Math.min(devicePixelRatio, 1.8, Math.sqrt(2760000 / (c.clientWidth * c.clientHeight)))
    const width = Math.max(1, Math.floor(c.clientWidth * scale)),
      height = Math.max(1, Math.floor(c.clientHeight * scale))
    if (c.width !== width || c.height !== height) {
      c.width = width
      c.height = height
    }
    gl.viewport(0, 0, width, height)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.disable(gl.DEPTH_TEST)
    gl.useProgram(this.sky.prog)
    gl.bindVertexArray(null)
    const night = sky === 'night' ? 1 : 0,
      sunset = sky === 'sunset',
      L = this.sky.loc
    gl.uniform2f(L('size'), width, height)
    gl.uniform2f(L('shift'), shift, 0.02)
    this.view = camera(eye, target, up, fov, width / height)
    const d = Math.max(R + 0.1, len(eye)),
      s = 1 / (2 * Math.tan(fov / 2))
    gl.uniform2f(
      L('center'),
      (this.view[12] * width) / (height * 2 * this.view[15]),
      this.view[13] / (2 * this.view[15]),
    )
    gl.uniform1f(L('radius'), (s * R) / Math.sqrt(d * d - R * R))
    gl.uniform3fv(L('air'), air)
    gl.uniform1f(L('slope'), land * clamp(dot(norm(sub(eye, target)), up) * 0.77, 0, 0.68))
    gl.uniform1f(L('land'), land)
    gl.uniform1f(L('night'), night)
    const horizon: V = night ? [0.28, 0.19, 0.5] : sunset ? [1, 0.63, 0.36] : [0.86, 0.97, 1]
    gl.uniform3fv(L('horizon'), horizon)
    gl.uniform3fv(L('zenith'), night ? [0.02, 0.03, 0.15] : sunset ? [0.35, 0.18, 0.59] : [0.18, 0.56, 0.98])
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.enable(gl.DEPTH_TEST)
    gl.useProgram(this.solid.prog)
    const S = this.solid.loc
    gl.uniformMatrix4fv(S('view'), false, this.view)
    gl.uniform3fv(S('eye'), eye)
    gl.uniform3fv(S('air'), air)
    gl.uniform1f(S('land'), land)
    gl.uniform1f(S('night'), night * 0.72)
    const look = norm(sub(eye, target)),
      right = norm(cross(up, look)),
      top = cross(look, right)
    const light = norm([-0.6, 0.87, 0.61])
    const orbital = norm(
      [0, 1, 2].map((i) => right[i] * light[0] + top[i] * light[1] + look[i] * light[2]) as V,
    )
    gl.uniform3fv(S('sun'), orbital)
    gl.uniform3fv(S('haze'), horizon)
  }
  draw(s: Shape, transform = id, tint = white, blend = false) {
    const gl = this.gl
    if (blend) {
      gl.enable(gl.BLEND)
      gl.depthMask(false)
    }
    gl.bindVertexArray(s.vao)
    gl.uniformMatrix4fv(this.solid.loc('model'), false, transform)
    gl.uniform3fv(this.solid.loc('tint'), tint)
    gl.uniform1i(this.solid.loc('shadowPass'), blend ? 1 : 0)
    gl.drawArrays(gl.TRIANGLES, 0, s.count)
    if (blend) {
      gl.disable(gl.BLEND)
      gl.depthMask(true)
    }
  }
  screen(p: V) {
    const v = this.view,
      coord = (i: number) => p[0] * v[i] + p[1] * v[i + 4] + p[2] * v[i + 8] + v[i + 12]
    const w = coord(3)
    return {
      x: (1 + coord(0) / w) * 0.5 * this.canvas.clientWidth,
      y: (1 - coord(1) / w) * 0.5 * this.canvas.clientHeight,
      visible: w > 0,
    }
  }
}
