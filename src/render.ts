import { panorama, meadow } from './atmosphere'
import { RenderBudget } from './quality'
import { add, east, mul, camera, cross, dot, len, matrix, norm, random, sub, tau, type V } from './math'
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
const sunVertex = `#version 300 es
uniform mat4 sunlight,model;
layout(location=0) in vec3 position;
void main(){ gl_Position=sunlight*model*vec4(position,1.); }`
const depthFragment = `#version 300 es
precision highp float;
void main(){}`
const fragment = `#version 300 es
precision highp float;
uniform vec3 eye,air,sun,tint,haze,vertical;
uniform vec2 anchor;
uniform float night,land,dusk,time,shadowSize;
uniform mat4 sunlight;
uniform highp sampler2DShadow depthMap;
uniform sampler2D grain;
in vec3 pos,N,color;
in float effect;
uniform bool shadowPass;
out vec4 frag;
float shade(vec3 n){
  if(shadowSize<2.)return 1.;
  vec3 p=(sunlight*vec4(pos+n*(34./shadowSize),1.)).xyz*.5+.5;
  float edge=smoothstep(.39,.495,max(abs(p.x-.5),abs(p.y-.5)));
  if(edge>=1.)return 1.;
  p.z-=.00038+.00045*(1.-max(0.,dot(n,sun)));
  if(shadowSize<800.)return mix(texture(depthMap,p),1.,edge);
  vec2 s=vec2(.72,.32)/shadowSize;
  float lit=texture(depthMap,vec3(p.xy+s,p.z))+texture(depthMap,vec3(p.xy-s,p.z))
   +texture(depthMap,vec3(p.xy+vec2(-s.y,s.x),p.z))+texture(depthMap,vec3(p.xy+vec2(s.y,-s.x),p.z));
  return mix(lit*.25,1.,edge);
}
void main(){
  float dist=length(eye-pos);
  if(shadowPass) {frag=vec4(color,max(0.,-effect)*(1.-land*smoothstep(29.,90.,dist)));return;}
  vec3 n=normalize(N);
  vec3 v=normalize(eye-pos);
  vec3 base=color*tint;
  vec3 radial=land>.5?vertical:normalize(pos);
  float ndl=dot(n,sun);
  float day=clamp(.24+.87*ndl,0.,1.);
  float sky=dot(n,radial)*.5+.5;
  float shadow=land>.5?shade(n):1.;
  vec3 light=mix(vec3(.48,.47,.6),vec3(.645,.72,.88),sky);
  vec3 direct=mix(vec3(1.135,1.068,1.),vec3(1.35,.86,.54),dusk);
  light=mix(light,direct,day*shadow);
  light=mix(light,vec3(.24,.23,.47)+sky*vec3(.17,.18,.27)+day*shadow*.24,night);
  float emission=effect<1.5?clamp(effect,0.,1.):0.;
  if(effect>1.5){
    vec2 uv=vec2(pos.x+.52*pos.y,pos.z-.68*pos.y)+anchor;
    float noise=texture(grain,uv*.097).r-.5;
    float field=texture(grain,uv*.029).r-.5;
    base*=1.+noise*.47+field*.48;
    if(effect>2.5){
      float wave=texture(grain,uv*vec2(.2,.48)+time*.032).r;
      float detail=texture(grain,uv*vec2(.042,.11)-time*.014).r;
      base+=.19*smoothstep(.60,.78,wave)+.29*(detail-.51);
    }
  }
  vec3 c=base*light;
  float rim=pow(1.-clamp(dot(n,v),0.,1.),3.);
  if(land>.5) {
    if(dist<1.6)discard;
    c+=rim*.055*sky*max(ndl,0.)*shadow;
    c=mix(c,base*1.12,emission);
    if(night+dusk>.0){
      float warmth=pow(max(0.,1.-dist*.065),2.);
      c+=base*warmth*vec3(.25,.135,.045)*(night+dusk);
    }
    c=mix(c,haze,.12*smoothstep(5.,40.,dist)+.88*smoothstep(33.,102.,dist));
  } else {
    if(length(pos)<55.){
      float facing=clamp(dot(radial,v),0.,1.);
      c+=pow(1.-facing,3.)*air*.44;
      c+=.04*vec3(.64,.8,1.)*max(0.,dot(n,radial));
    }
    c=mix(c,base,emission);
  }
  frag=vec4(c,1.);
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
uniform float radius,land,night,dusk,pitch,bearing,time;
uniform sampler2D stars,clouds;
in vec2 uv;
out vec4 frag;
void main(){
 vec2 u=(uv-.5)*size/size.y;
 vec3 galaxy=texture(stars, (uv-.5)*size/max(size.x,size.y)+.5+shift).rgb;
 if(land<.5){
   float outer=max(0.,length(u-center)-radius);
   float halo=.23*exp(-outer*11.)+.53*exp(-outer*85.);
   frag=vec4(galaxy+air*halo,1.);return;
 }
 vec3 ray=normalize(vec3(u,.806));
 float h=ray.y*cos(pitch)-ray.z*sin(pitch);
 float a=atan(ray.x,ray.z*cos(pitch)+ray.y*sin(pitch))+bearing;
 float height=smoothstep(-.075,.56,h);
 vec3 c=mix(horizon,zenith,pow(height,.59))+night*galaxy*.84;
 float d=distance(vec3(sin(a),h,cos(a)),vec3(-.442,.225,.897));
 c+=.31*vec3(1.,.75,.4)*exp(-d*4.3);
 c=mix(c,vec3(1.,.986,.85),1.-smoothstep(.043,.047,d));
 if(h>-.035 && h<.62){
   vec4 cloud=texture(clouds,vec2(a*.15915494+.52+time*.00024,clamp(.935-h*1.54,0.,1.)));
   vec3 tint=mix(vec3(1.),vec3(1.13,.77,.62),dusk);
   tint=mix(tint,vec3(.46,.395,.675),night);
   float fog=smoothstep(-.035,.035,h)*(1.-smoothstep(.46,.6,h));
   c=mix(c,cloud.rgb*tint,fog*cloud.a*.9);
 }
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
  private depth
  private fb: WebGLFramebuffer
  private map: WebGLTexture
  private mapSize = 1
  private panorama: WebGLTexture
  private grain: WebGLTexture
  readonly budget = new RenderBudget()
  private buffers = new Set<Shape>()
  private view = id
  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'default' })
    if (!gl) throw new Error('Enable WebGL 2 to explore these planets.')
    this.gl = gl
    this.sky = program(gl, skyVertex, skyFragment)
    this.solid = program(gl, vertex, fragment)
    this.depth = program(gl, sunVertex, depthFragment)
    this.fb = gl.createFramebuffer()!
    this.map = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, this.map)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, 1, 1, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.map, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(this.solid.prog)
    gl.uniform1i(this.solid.loc('depthMap'), 3)
    gl.uniform1i(this.solid.loc('grain'), 2)
    gl.useProgram(this.sky.prog)
    gl.uniform1i(this.sky.loc('clouds'), 1)
    this.panorama = this.paint(gl.TEXTURE1, panorama())
    this.grain = this.paint(gl.TEXTURE2, meadow())
    this.texture = this.paint(gl.TEXTURE0, starTexture())
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
  }
  private paint(unit: number, canvas: HTMLCanvasElement) {
    const gl = this.gl,
      texture = gl.createTexture()!
    gl.activeTexture(unit)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
    gl.generateMipmap(gl.TEXTURE_2D)
    return texture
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
    for (const t of [this.map, this.grain, this.panorama, this.texture]) this.gl.deleteTexture(t)
    this.gl.deleteFramebuffer(this.fb)
    for (const s of [this.sky, this.solid, this.depth]) this.gl.deleteProgram(s.prog)
  }
  begin(
    eye: V,
    target: V,
    up: V,
    fov: number,
    air: V,
    sky: string,
    land: number,
    shift: number,
    anchor: V = [0, 0, 0],
    time = 0,
    cast?: () => void,
  ) {
    const c = this.canvas,
      gl = this.gl
    const scale = this.budget.scale(c.clientWidth, c.clientHeight, devicePixelRatio)
    const width = Math.max(1, Math.floor(c.clientWidth * scale)),
      height = Math.max(1, Math.floor(c.clientHeight * scale))
    if (c.width !== width || c.height !== height) {
      c.width = width
      c.height = height
    }
    const look = norm(sub(eye, target)),
      right = norm(cross(up, look)),
      top = cross(look, right),
      e = east(up),
      north = cross(up, e)
    const sun = land
      ? norm(add(mul(up, sky === 'sunset' ? 0.75 : 1.26), add(mul(e, -1), mul(north, -0.46))))
      : norm(add(mul(look, 0.61), add(mul(right, -0.6), mul(top, 0.87))))
    const x = norm(cross(up, sun)),
      y = cross(sun, x)
    const projected = new Float32Array([
      x[0] / 31,
      y[0] / 31,
      -sun[0] / 64,
      0,
      x[1] / 31,
      y[1] / 31,
      -sun[1] / 64,
      0,
      x[2] / 31,
      y[2] / 31,
      -sun[2] / 64,
      0,
      0,
      0,
      0,
      1,
    ])
    const resolution = [768, 1024, Math.min(width, height) < 550 ? 1536 : 2048][this.budget.tier]
    if (cast) {
      if (this.mapSize !== resolution) {
        this.mapSize = resolution
        gl.activeTexture(gl.TEXTURE3)
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.DEPTH_COMPONENT24,
          resolution,
          resolution,
          0,
          gl.DEPTH_COMPONENT,
          gl.UNSIGNED_INT,
          null,
        )
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb)
      gl.viewport(0, 0, resolution, resolution)
      gl.enable(gl.DEPTH_TEST)
      gl.clear(gl.DEPTH_BUFFER_BIT)
      gl.useProgram(this.depth.prog)
      gl.uniformMatrix4fv(this.depth.loc('sunlight'), false, projected)
      cast()
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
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
    gl.uniform1f(L('pitch'), Math.asin(Math.max(-1, Math.min(1, dot(look, up)))))
    gl.uniform1f(L('bearing'), Math.atan2(-dot(look, e), -dot(look, north)))
    gl.uniform1f(L('time'), time)
    gl.uniform1f(L('dusk'), sunset ? 1 : 0)
    gl.uniform1f(L('land'), land)
    gl.uniform1f(L('night'), night)
    const horizon: V = night ? [0.28, 0.19, 0.5] : sunset ? [1, 0.63, 0.36] : [0.84, 0.948, 1]
    gl.uniform3fv(L('horizon'), horizon)
    gl.uniform3fv(
      L('zenith'),
      night ? [0.02, 0.03, 0.15] : sunset ? [0.35, 0.18, 0.59] : [0.165, 0.505, 0.953],
    )
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.enable(gl.DEPTH_TEST)
    gl.useProgram(this.solid.prog)
    const S = this.solid.loc
    gl.uniformMatrix4fv(S('view'), false, this.view)
    gl.uniform3fv(S('eye'), eye)
    gl.uniform3fv(S('air'), air)
    gl.uniform1f(S('land'), land)
    gl.uniform1f(S('night'), night)
    gl.uniform1f(S('dusk'), sunset ? 1 : 0)
    gl.uniform1f(S('time'), time)
    gl.uniform1f(S('shadowSize'), cast ? resolution : 0)
    gl.uniformMatrix4fv(S('sunlight'), false, projected)
    // All texture frequencies repeat at 1 km. Reduce the world offset in
    // doubles, before the GPU sees it, even when a planet has Earth radius.
    gl.uniform2f(S('anchor'), (anchor[0] + 0.52 * anchor[1]) % 1000, (anchor[2] - 0.68 * anchor[1]) % 1000)
    gl.uniform3fv(S('vertical'), up)
    gl.uniform3fv(S('sun'), sun)
    gl.uniform3fv(S('haze'), horizon)
  }
  cast(s: Shape, transform: Float32Array) {
    const gl = this.gl
    gl.bindVertexArray(s.vao)
    gl.uniformMatrix4fv(this.depth.loc('model'), false, transform)
    gl.drawArrays(gl.TRIANGLES, 0, s.count)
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
