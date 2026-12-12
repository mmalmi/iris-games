import { Materials } from './materials'
import { meadow } from './atmosphere'
import { RenderBudget } from './quality'
import { add, east, mul, camera, cross, dot, len, matrix, norm, random, sub, tau, type V } from './math'
import { mapRadius as R } from './catalog'
import type { Mesh } from './mesh'

// Sway only flexible blade tips. Both passes use the same local coordinates.
const wind = `
uniform float time;
layout(location=4) in vec3 skin;
uniform mat4 joints[15];
// Attribute 4 defaults to zero on static scenery. Avatars use 1-based
// joint indices and an 8-bit blend weight in both rendering passes.
mat4 bones(){
  mat4 a=joints[int(skin.x)-1];
  if(skin.z==0.)return a;
  mat4 b=joints[int(skin.y)-1];
  return a+(b-a)*(skin.z/255.);
}
vec3 breeze(vec3 p,float finish){
 if(finish>13.1&&finish<13.4 && time>0.){
   float a=dot(p,vec3(.71,.34,1.61));
   p.x+=.025*sin(a+time*2.7)+.008*sin(a*3.1+time*4.4);
 }
 return p;
}`
const vertex = `#version 300 es
${wind}
uniform mat4 view,model;
uniform vec3 meshUp;
out vec2 texcoord;
out vec3 tangent;
out float altitude;
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 albedo;
layout(location=3) in float kind;
out vec3 pos,N,color;
out float effect;
void main(){
  vec4 p=vec4(breeze(position,kind),1.);
  vec3 n=normal;
  if(skin.x>0.){
    mat4 b=bones();
    p=b*p;
    n=mat3(b)*n;
  }
  p=model*p;
  gl_Position=view*p;
  pos=p.xyz;
  N=normalize(mat3(model)*n);
  color=albedo;
  effect=kind;
  altitude=dot(position,meshUp);
  texcoord=vec2(0.);
  tangent=vec3(1.,0.,0.);
  if((kind>=4. && kind<=7.)||kind==9.) {
    // Project per face so eaves and gables follow the slope of the roof.
    bool flatTop=abs(dot(normal,meshUp))>.98 || kind==9.;
    vec3 axis=abs(meshUp.y)<.995?vec3(0.,1.,0.):vec3(0.,0.,1.);
    vec3 t=normalize(flatTop?cross(axis,meshUp):cross(meshUp,normal));
    vec3 b=cross(flatTop?meshUp:normal,t);
    float metres=kind==4.?2.6:kind==5.?1.8:kind==6.?4.4:kind==7.?2.35:2.55;
    texcoord=vec2(dot(t,position),-dot(b,position))/metres;
    tangent=mat3(model)*t;
  }
}`
const sunVertex = `#version 300 es
${wind}
layout(location=3) in float kind;
uniform mat4 sunlight,model;
layout(location=0) in vec3 position;
void main(){
  vec4 p=vec4(breeze(position,kind),1.);
  if(skin.x>0.)p=bones()*p;
  gl_Position=sunlight*model*p;
}`
const depthFragment = `#version 300 es
precision highp float;
void main(){}`
// The upper hemisphere fills the texture. Align the recorded sun with
// the directional light used for shadows and keep the horizon level.
const environment = `
uniform sampler2D clouds,ridge;
uniform bool skyline,hills;
vec2 skyUV(float azimuth,float h){
  return vec2(azimuth*.15915494+.921,1.-asin(clamp(h,0.,1.))*.63661977);
}
// A narrow band of alpine terrain fades to haze at the streaming boundary.
vec3 horizonBand(vec3 sky,float a,float h){
  if(!hills||h>.295)return sky;
  vec3 hill=textureLod(ridge,vec2(a*.15915494+.921,1.-h*3.38),.55).rgb;
  float mask=(1.-smoothstep(.085,.225,hill.b-hill.r))*(1.-smoothstep(.64,.82,hill.b));
  return mix(sky,hill,.77*mask*(1.-smoothstep(.228,.295,h)));
}`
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
${environment}
uniform highp sampler2DArray maps;
uniform int loaded;
uniform int lightCount;
uniform vec3 street[8];
uniform vec3 east;
in vec2 texcoord;
in vec3 tangent;
in float altitude;

vec3 reflection(vec3 r) {
  float h=dot(r,vertical);
  float a=atan(dot(r,east),dot(r,cross(vertical,east)));
  vec3 reflected=skyline?textureLod(clouds,skyUV(a,h),2.).rgb:haze;
  reflected=horizonBand(reflected,a,h);
  vec2 p=vec2(a*.15915494,.43);
  float canopy=textureLod(grain,p*vec2(4.,1.),1.).r;
  float edge=.048+(canopy-.5)*.31;
  vec3 ground=mix(vec3(.24,.205,.157),vec3(.085,.14,.08)+canopy*.085,smoothstep(-.25,.04,h));
  return mix(ground,reflected,smoothstep(edge-.025,edge+.028,h))*mix(vec3(1.),vec3(.22,.25,.44),night)*mix(vec3(1.),vec3(1.,.72,.53),dusk);
}

// All final lighting here is linear. Fade into the horizon after tone mapping.
vec3 film(vec3 light) {
  return sqrt(clamp(light*(2.51*light+.03)/(light*(2.43*light+.59)+.14),0.,1.));
}
void main(){
  float dist=length(eye-pos);
  if(shadowPass){frag=vec4(color,max(0.,-effect)*(1.-land*smoothstep(29.,90.,dist)));return;}
  vec3 n=normalize(N);
  vec3 v=normalize(eye-pos);
  float emission=effect<1.5?clamp(effect,0.,1.):0.;
  vec3 base=color*tint;
  if(land<.5){
    vec3 radial=normalize(pos);
    float day=clamp(.24+.87*dot(n,sun),0.,1.);
    vec3 light=mix(vec3(.48,.47,.6),vec3(.645,.72,.88),dot(n,radial)*.5+.5);
    light=mix(light,vec3(1.135,1.068,1.),day);
    vec3 c=base*light;
    if(length(pos)<55.){
      float facing=clamp(dot(radial,v),0.,1.);
      c+=pow(1.-facing,3.)*air*.44;
      c+=.04*vec3(.64,.8,1.)*max(0.,dot(n,radial));
    }
    frag=vec4(mix(c,base,emission),1.);
    return;
  }
  if(dist<1.6)discard;
  float shadow=shade(n);
  int id=int(effect+.5);
  float gloss=.038;
  float exponent=24.;
  float occlusion=1.;
  float mirror=0.;
  if(id>=2 && id!=10)base=color;
  float luma=dot(base,vec3(.24,.68,.08));
  base=mix(vec3(luma),base,.78);

  if(id==2||id==3){
    // Share a continuous world projection across streamed terrain tiles.
    vec2 uv=vec2(pos.x+.52*pos.y,pos.z-.68*pos.y)+anchor;
    float noise=texture(grain,uv*.097).r-.5;
    float field=texture(grain,uv*.029).r-.5;
    base*=1.+noise*.47+field*.48;
    if(id==3){
      float wave=texture(grain,uv*vec2(.2,.48)+time*.032).r-.5;
      float detail=texture(grain,uv*vec2(.042,.11)-time*.014).r-.5;
      n=normalize(n+.4*(wave*east+detail*cross(vertical,east)));
      base*=.82+wave*.18+detail*.29;
      gloss=.32; exponent=220.; mirror=.2;
    }else if((loaded&32)!=0){
      vec2 st=uv*.273;
      vec3 soil=texture(maps,vec3(st,10.)).rgb;
      vec2 bump=texture(maps,vec3(st,11.)).rg*2.-1.;
      n=normalize(n+.62*(bump.x*vec3(1.,.52,0.)-bump.y*vec3(0.,-.68,1.)));
      float fleck=dot(soil,vec3(.58,.42,0.));
      if(color.g>color.r && color.g>color.b){
        base=mix(soil*vec3(.84,1.08,1.19),base*vec3(.86,.61,.72),.29);
        base*=1.+field*.52+noise*.32;
      }else base*=.59+fleck;
      gloss=.013;
    }
  }else if((id>=4 && id<=7)||id==9){
    // Walls, boards, tile, masonry and paving. Local coordinates stay fixed
    // while the camera origin moves and the mill turns.
    int layer=id==9?4:id-4;
    if((loaded&(1<<layer))!=0){
      vec3 albedo=texture(maps,vec3(texcoord,float(layer*2))).rgb;
      vec2 bump=texture(maps,vec3(texcoord,float(layer*2+1))).rg*2.-1.;
      vec3 t=normalize(tangent);
      float relief=id==4?.43:id==9?1.32:.9;
      n=normalize(n+relief*(t*bump.x+cross(n,t)*bump.y));
      if(id==4)base=albedo*(base*.79+.39);
      if(id==5)base=albedo*mix(vec3(.7),base*vec3(2.,2.55,3.),.75);
      if(id==6)base=albedo*(vec3(.68,.77,.91)+base*.76);
      if(id==7)base=albedo*vec3(1.74,1.81,1.93)*(.54+base*.68);
      if(id==9)base=albedo*(.8+base*.32);
    }
    occlusion=id==9?1.:mix(.62,1.,smoothstep(.0,.93,altitude));
    gloss=id==4?.009:id==9?.056:.026;
  }else if(id==8 || id==11 || id==12){
    mirror=id==8?.44:id==11?.58:.76;
    exponent=id==11?128.:360.;
    gloss=id==11?.56:.78;
    if(id==8)base*=.36;
  }else if(id==13){
    if(base.g>base.b)base=base*vec3(.91,.77,.54)+vec3(.035,.0,.0);
    vec2 p=vec2(pos.x+.52*pos.y,pos.z-.68*pos.y)+anchor;
    base*=.69+.66*texture(grain,p*.493).r;
    gloss=.012;
  }
  float sky=clamp(.5+.5*dot(n,vertical),0.,1.);
  float nl=max(0.,dot(n,sun));
  float nv=clamp(dot(v,n),0.,1.);
  vec3 indirect=mix(vec3(.19,.155,.104),vec3(.29,.375,.52),sky*sky);
  vec3 direct=mix(vec3(1.7,1.55,1.27),vec3(1.87,.79,.34),dusk);
  indirect*=mix(vec3(1.),vec3(.76,.54,.67),dusk);
  indirect=mix(indirect,vec3(.049,.044,.123)*(sky+.31),night);
  direct=mix(direct,vec3(.097,.107,.223),night);
  vec3 linear=base*base*(indirect*occlusion+direct*(nl*shadow));
  for(int i=0;i<lightCount;i++){
    vec3 toLamp=street[i]-pos;
    float r2=dot(toLamp,toLamp);
    if(r2<64.){
      float fade=1.-r2/64.;
      float cosine=max(0.,dot(n,toLamp)*inversesqrt(r2+.01));
      linear+=vec3(1.,.51,.18)*base*base*(cosine*fade*fade*11./(2.+r2));
    }
  }
  if(id==13)linear+=base*base*direct*.19*shadow*max(0.,-dot(n,sun));
  if(mirror>0.){
    vec3 env=reflection(reflect(-v,n));
    float fresnel=mirror+(1.-mirror)*pow(1.-nv,5.);
    if(id==12)env*=vec3(.76,.91,1.);
    linear=mix(linear,env*env,fresnel);
  }
  float highlight=pow(max(0.,dot(normalize(v+sun),n)),exponent);
  linear+=direct*nl*shadow*gloss*highlight*(exponent+8.)*.0625;
  float warmth=pow(max(0.,1.-dist*.065),2.);
  linear+=base*base*warmth*vec3(.32,.107,.03)*(night+dusk);
  vec3 c=film(linear*.66);
  c=mix(c,color*1.12,emission);
  float fog=.155*smoothstep(2.,41.,dist)+.845*smoothstep(33.,102.,dist);
  frag=vec4(mix(c,haze,fog),1.);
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
uniform sampler2D stars;
uniform float focal;
${environment}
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
 vec3 ray=normalize(vec3(u,focal));
 float h=ray.y*cos(pitch)-ray.z*sin(pitch);
 float a=atan(ray.x,ray.z*cos(pitch)+ray.y*sin(pitch))+bearing;
 float height=smoothstep(-.075,.56,h);
 vec3 c=mix(horizon,zenith,pow(height,.59));
 if(skyline){
   vec3 sky=horizonBand(texture(clouds,skyUV(a,h)).rgb,a,h);
   sky=mix(sky,sky*vec3(1.18,.74,.62)+vec3(.06,.018,.02),dusk);
   sky=mix(sky,sky*vec3(.16,.18,.38),night);
   c=mix(c,sky,smoothstep(-.009,.095,h)*(.95-.28*dusk-.17*night));
 }
 frag=vec4(c+night*galaxy*.84,1.);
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
export type Shape = { vao: WebGLVertexArrayObject; buffer: WebGLBuffer; count: number; up: V }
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
  private materials: Materials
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
    gl.uniform1i(this.solid.loc('maps'), 4)
    gl.uniform1i(this.solid.loc('clouds'), 1)
    gl.uniform1i(this.solid.loc('ridge'), 5)
    gl.useProgram(this.sky.prog)
    gl.uniform1i(this.sky.loc('clouds'), 1)
    gl.uniform1i(this.sky.loc('ridge'), 5)
    this.materials = new Materials(gl)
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
  upload(mesh: Mesh, up: V = [0, 1, 0], skin?: Uint8Array): Shape {
    const gl = this.gl,
      vao = gl.createVertexArray()!,
      buffer = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    const data = new Float32Array(mesh.data)
    if (skin) {
      gl.bufferData(gl.ARRAY_BUFFER, data.byteLength + skin.byteLength, gl.STATIC_DRAW)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data)
      gl.bufferSubData(gl.ARRAY_BUFFER, data.byteLength, skin)
      gl.enableVertexAttribArray(4)
      gl.vertexAttribPointer(4, 3, gl.UNSIGNED_BYTE, false, 3, data.byteLength)
    } else gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, i === 3 ? 1 : 3, gl.FLOAT, false, 40, i * 12)
    }
    const shape = { vao, buffer, up, count: mesh.data.length / 10 }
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
    this.materials.dispose()
    for (const t of [this.map, this.grain, this.texture]) this.gl.deleteTexture(t)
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
    if (land) this.materials.land()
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
      ? norm(add(mul(up, sky === 'sunset' ? 0.6 : 0.92), add(mul(e, -1), mul(north, -0.46))))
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
      gl.uniform1f(this.depth.loc('time'), time)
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
    gl.uniform1i(L('skyline'), this.materials.skyline ? 1 : 0)
    gl.uniform1i(L('hills'), this.materials.hills ? 1 : 0)
    gl.uniform1f(L('focal'), s)
    gl.uniform1f(L('radius'), (s * R) / Math.sqrt(d * d - R * R))
    gl.uniform3fv(L('air'), air)
    gl.uniform1f(L('pitch'), Math.asin(Math.max(-1, Math.min(1, dot(look, up)))))
    gl.uniform1f(L('bearing'), Math.atan2(-dot(look, e), -dot(look, north)))
    gl.uniform1f(L('time'), time)
    gl.uniform1f(L('dusk'), sunset ? 1 : 0)
    gl.uniform1f(L('land'), land)
    gl.uniform1f(L('night'), night)
    const horizon: V = night ? [0.28, 0.19, 0.5] : sunset ? [1, 0.63, 0.36] : [0.568, 0.636, 0.685]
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
    gl.uniform3fv(S('east'), e)
    gl.uniform1i(S('skyline'), this.materials.skyline ? 1 : 0)
    gl.uniform1i(S('hills'), this.materials.hills ? 1 : 0)
    gl.uniform1i(S('loaded'), this.materials.loaded)
    gl.uniform3fv(S('haze'), horizon)
  }
  lamps(origin: V, lights: V[] = []) {
    const gl = this.gl,
      S = this.solid.loc
    gl.uniform1i(S('lightCount'), lights.length)
    if (lights.length)
      gl.uniform3fv(
        S('street[0]'),
        lights.flatMap((point) => sub(point, origin)),
      )
  }
  pose(joints: Float32Array, cast: boolean) {
    const program = cast ? this.depth : this.solid
    this.gl.uniformMatrix4fv(program.loc('joints[0]'), false, joints)
  }
  cast(s: Shape, transform: Float32Array) {
    const gl = this.gl
    gl.bindVertexArray(s.vao)
    gl.uniformMatrix4fv(this.depth.loc('model'), false, transform)
    gl.drawArrays(gl.TRIANGLES, 0, s.count)
  }
  draw(s: Shape, transform: Float32Array = id, tint = white, blend = false) {
    const gl = this.gl
    if (blend) {
      gl.enable(gl.BLEND)
      gl.depthMask(false)
    }
    gl.bindVertexArray(s.vao)
    gl.uniformMatrix4fv(this.solid.loc('model'), false, transform)
    gl.uniform3fv(this.solid.loc('tint'), tint)
    gl.uniform3fv(this.solid.loc('meshUp'), s.up)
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
