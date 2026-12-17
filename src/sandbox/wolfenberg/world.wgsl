// Inputs are the existing 36-byte Iris vertex and a per-draw transform.
// The host supplies lights and owns every shader and render target.
struct World {
    vp: mat4x4f,
    eye: vec4f,
    focus: vec4f,
    lamps: array<vec4f, 12>,
    power: array<vec4f, 12>,
}
struct Instance {
    model: mat4x4f,
    tint: vec4f,
    info: vec4u,
}
@group(0) @binding(0) var<uniform> scene: World;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var reflection: texture_2d<f32>;
@group(0) @binding(5) var lampShadow: texture_depth_2d;
@group(0) @binding(6) var isoRepeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;

struct Vertex {
    @location(0) pos: vec3f,
    @location(1) normal: vec3f,
    @location(2) uv: vec2f,
    @location(3) paint: vec4f,
    @builtin(instance_index) index: u32,
}
struct Fragment {
    @builtin(position) clip: vec4f,
    @location(0) pos: vec3f,
    @location(1) normal: vec3f,
    @location(2) uv: vec2f,
    @location(3) paint: vec4f,
    @location(4) @interpolate(flat) info: vec4u,
}
const sun = vec3f(-0.601,0.461,0.653);
const blue = vec3f(.34,.61,.8);
const fog = vec3f(.037,.046,.054);
const moonU = vec3f(0.00075139,0.00097958,0.);
const moonV = vec3f(-0.00063966,0.00049066,-0.00093512);
const moonZ = vec3f(-0.00023115,0.00017731,0.00025115);
const LAMP_TAPS = array<vec2f, 8>(
    vec2f(0.0011000,0.0000000),
    vec2f(-0.0011208,0.0010267),
    vec2f(0.0001696,-0.0019326),
    vec2f(0.0014359,0.0018729),
    vec2f(-0.0027375,-0.0004842),
    vec2f(0.0027000,-0.0017176),
    vec2f(-0.0009397,0.0034959),
    vec2f(-0.0018621,-0.0035852),
);
fn moonSpace(p: vec3f) -> vec3f {
    let v = p-scene.focus.xyz;
    return vec3f(dot(v,moonU),dot(v,moonV),.5-dot(v,moonZ));
}
@vertex fn shadow(v: Vertex) -> @builtin(position) vec4f {
    return vec4f(moonSpace((objects[v.index].model*vec4f(v.pos,1)).xyz),1);
}
// A near cut just below the lantern excludes its own glass and hood.
fn lampSpace(p:vec3f) -> vec4f {
    let d=p-scene.lamps[0].xyz;
    return vec4f(d.xy*.36,(-d.z-15.)*1.05,-d.z);
}
@vertex fn localShadow(v:Vertex) -> @builtin(position) vec4f {
    return lampSpace((objects[v.index].model*vec4f(v.pos,1)).xyz);
}
fn lampVisibility(p:vec3f,n:vec3f) -> f32 {
    let h=lampSpace(p+.43*n);
    if(h.w<=15.){return 1.;}
    let q=h.xyz/h.w;
    let edge=max(abs(q.x),abs(q.y));
    if(edge>=.99){return 1.;}
    let uv=q.xy*vec2f(.5,-.5)+.5;
    let fade=1.-smoothstep(.76,.99,edge);
    let z=q.z-.0005;
    var sum=0.;
    for(var i=0u;i<8u;i++){
        sum+=textureSampleCompareLevel(lampShadow,compare,uv+LAMP_TAPS[i],z);
    }
    return mix(1.,.045+sum*.119,fade);
}
@vertex fn vertex(v: Vertex) -> Fragment {
    let o = objects[v.index];
    let world = o.model * vec4f(v.pos,1);
    var c = scene.vp * world;
    c.z = .5*(c.z+c.w);
    let basis = mat3x3f(o.model[0].xyz,o.model[1].xyz,o.model[2].xyz);
    let inv = vec3f(1)/max(vec3f(.000001),vec3f(dot(basis[0],basis[0]),dot(basis[1],basis[1]),dot(basis[2],basis[2])));
    let flip = select(1.,-1.,o.info.z==1u);
    let scale = vec3f(1,1,flip);
    return Fragment(c,world.xyz*scale,(basis*(v.normal*inv))*scale,v.uv,v.paint*o.tint,o.info);
}

fn visibility(p: vec3f,n: vec3f) -> f32 {
    let s = moonSpace(p+n*1.1);
    let edge = max(abs(s.x),abs(s.y));
    if(edge>=.995){return 1.;}
    let uv = s.xy*vec2f(.5,-.5)+.5;
    let feather = 1.-smoothstep(.88,.995,edge);
    let z = s.z-.0005;
    let light = textureSampleCompareLevel(shadows,compare,uv+vec2f(-.00042,-.00042),z)
              + textureSampleCompareLevel(shadows,compare,uv+vec2f(.00042,-.00042),z)
              + textureSampleCompareLevel(shadows,compare,uv+vec2f(-.00042,.00042),z)
              + textureSampleCompareLevel(shadows,compare,uv+vec2f(.00042,.00042),z);
    return mix(1.,.25*light,feather);
}
fn visibilityFast(p: vec3f,n: vec3f) -> f32 {
    let s = moonSpace(p+n*1.1);
    let edge = max(abs(s.x),abs(s.y));
    if(edge>=.995){return 1.;}
    let uv = s.xy*vec2f(.5,-.5)+.5;
    let feather = 1.-smoothstep(.88,.995,edge);
    let light = textureSampleCompareLevel(shadows,compare,uv,s.z-.0005);
    return mix(1.,light,feather);
}
fn luminance(c:vec3f) -> f32 {return dot(c,vec3f(.22,.71,.07));}
fn noise(x:vec2f) -> f32 {
    let p=fract(x.xyx*vec3f(.1031,.11369,.13787));
    let q=p+dot(p,p.yzx+19.19);
    return fract((q.x+q.y)*q.z);
}
// GGX microfacet lobe with Schlick Fresnel and Smith masking.
fn shadeFast(n:vec3f,v:vec3f,l:vec3f,a2:f32,k:f32,gv:f32,f0:vec3f,diff:vec3f) -> vec3f {
    let ndl = dot(n,l);
    if(ndl<=0.){return vec3f(0);}
    let h = normalize(v+l);
    let ndh = max(dot(n,h),0.);
    let vdh = max(dot(v,h),0.);
    let f = ndh*ndh*(a2-1.)+1.;
    let spec = a2/max(3.14159*f*f,.00002);
    let geom = .25/((ndl*(1.-k)+k)*gv);
    let u = 1.-vdh;
    let u2 = u*u;
    let fr = f0+(1.-f0)*(u2*u2*u);
    return ndl*(diff + min(vec3f(4.),fr*spec*geom));
}
fn windowColor(p:vec3f,uv:vec2f,mask:vec4f) -> vec3f {
    let border=max(abs(uv.x-.5),abs(uv.y-.5))*2.;
    let b2=border*border;
    let flecks=.965+.07*noise(floor(p.xz*1.9)+p.y);
    let glass=mask.rgb*mask.rgb*flecks*(.68-.45*b2*b2);
    let wick=vec2f(uv.x-.5,uv.y-.54)*vec2f(10.,5.);
    let fuel=smoothstep(.72,.93,mask.r)*smoothstep(.45,.69,mask.g);
    return glass+vec3f(2.6,1.66,.62)*fuel*exp(-dot(wick,wick));
}

@fragment fn skyFragment(f:Fragment) -> @location(0) vec4f {
    let t=textureSample(surface,linear,f.uv);
    let sky=pow(t.rgb,vec3f(1.72))*vec3f(.54,.57,.56);
    return vec4f(mix(sky,vec3f(dot(sky,vec3f(.21,.72,.07))),.34)+fog*.14,6000);
}

@fragment fn mistFragment(f:Fragment) -> @location(0) vec4f {
    let id=f.info.x;
    let t=textureSample(surface,linear,f.uv);
    let mask=f.paint;
    let base=t.rgb*mask.rgb;
    var glow=base*base;
    var alpha=mask.a*t.a;
    if (id==12u) {glow*=1.32;alpha*=.54;}
    else if (id==116u) {glow*=2.0;alpha*=.11;}
    else if (id==10u) {glow*=1.1;alpha*=.22;}
    else if (id==117u || id==11u) {glow*=1.1;alpha*=.21;}
    else if (id==20u) {glow*=vec3f(.54,.82,1.04);alpha*=.5;}
    else if (id==21u) {glow*=.46;}
    else if (id==17u || id==22u) {glow*=2.6;}
    else if (id==120u) {glow*=2.;alpha*=.43;}
    return vec4f(glow,alpha);
}

// The Mauser and FG42 use a constant atlas sample on the optical faces.
// Keep the retaining rings metallic. Reflect a cool horizon in the curved glass.
fn scopeGlass(id:u32,uv:vec2f) -> bool {
    let rifle=id==33u || id==42u || id==127u || id==129u;
    return rifle && all(abs(uv-vec2f(.73,.62))<vec2f(.00001));
}
fn scopeReflection(n:vec3f,v:vec3f,paint:vec3f) -> vec3f {
    let r=reflect(-v,n);
    let fresnel=.042+.958*pow(1.-clamp(dot(n,v),0.,1.),5.);
    let sky=smoothstep(.02,.48,r.z);
    let skyColor=mix(vec3f(.012,.023,.044),vec3f(.34,.68,1.),sky);
    return skyColor*fresnel+paint*paint*.13;
}

// Lightweight shading for blurred puddle reflections (mip-sampled on rough wet stone).
@fragment fn mirrorFragment(f:Fragment) -> @location(0) vec4f {
    let id=f.info.x;
    let texId=f.info.y;
    let p=f.pos;
    let uv=f.uv;
    let t=textureSample(surface,linear,uv);
    let mask=f.paint;
    let eye=vec3f(scene.eye.x,scene.eye.y,-scene.eye.z);
    let toEye=eye-p;
    let dist=length(toEye);
    if(id==9u) {
        return vec4f(windowColor(p,uv,mask),dist);
    }
    let v=toEye/max(dist,.0001);
    var n=normalize(f.normal+vec3f(.00001));
    if(dot(n,v)<0.) {n=-n;}
    let base=t.rgb*mask.rgb;
    var rough=.59;
    var metal=.0;
    var albedo=pow(max(vec3f(.012),base),vec3f(1.64))*1.28;
    let iron=texId==1u && uv.x<.5 && uv.y>.5;
    let weapon=texId==3u && uv.x>.5 && uv.y>.5;
    let glass=scopeGlass(id,uv);
    if (texId==1u) {
        albedo=pow(t.rgb,vec3f(1.7))*(mask.rgb*.57+.08);
        rough=select(.59,.28,iron);
        metal=select(.055,.62,iron);
    } else if (id==121u || id==122u) {
        albedo=mask.rgb*.48+.012;
        rough=.32;metal=.7;
    } else if (glass) {
        albedo=vec3f(.009,.021,.036);
        rough=.16;
    } else if (weapon) {
        albedo=pow(max(base,vec3f(.018)),vec3f(1.25))*.75+vec3f(.024);
        metal=.7;
        rough=.29;
    }
    let sky=clamp(.5+.5*n.z,0.,1.);
    let ao=.55+.45*smoothstep(-3.,29.,p.z);
    let ndvRaw=clamp(dot(n,v),0.,1.);
    let ndv=max(ndvRaw,.025);
    let omv=1.-ndvRaw;
    let omv2=omv*omv;
    let rim=omv2*omv2;
    let r2=rough*rough;
    let a2=r2*r2;
    let k=(rough+1.)*(rough+1.)*.125;
    let gv=ndv*(1.-k)+k;
    let f0=mix(vec3f(.043),albedo,metal);
    let diff=(1.-metal)*albedo*.32;
    var color=albedo*(vec3f(.049,.052,.059)+vec3f(.106,.118,.139)*sky)*ao;
    if(dot(n,sun)>0.) {
        let shadeMoon=visibilityFast(p,n);
        color+=shadeFast(n,v,sun,a2,k,gv,f0,diff)*vec3f(1.02,1.18,1.34)*shadeMoon*ao;
    }
    color+=rim*blue*(.013+metal*.16)*sky;
    for(var i=0u;i<8u;i++){
        let lamp=scene.lamps[i];
        let d=lamp.xyz-p;
        let d2=dot(d,d);
        let u=d2*lamp.w;
        if(u<1.){
            let atten=1.-u;
            let flux=scene.power[i].rgb*atten*atten/(d2+196.);
            let l=d*inverseSqrt(max(d2,.0001));
            color+=(shadeFast(n,v,l,a2,k,gv,f0,diff)+albedo*.017)*flux*ao;
        }
    }
    if(glass) {color+=scopeReflection(n,v,mask.rgb);}
    if(id==8u) {color+=albedo*.24;}
    let density=.00087+exp(-max(0.,p.z)*.012)*.00054;
    let fFog=1.-exp(-dist*density);
    color=mix(color,fog,fFog*.86);
    return vec4f(color,dist);
}

@fragment fn fragment(f:Fragment) -> @location(0) vec4f {
    let id=f.info.x;
    let texId=f.info.y;
    let overlay=f.info.w==2u;
    let p=f.pos;
    let uv=f.uv;
    let t=textureSample(surface,linear,uv);
    let dx=dpdx(uv);
    let dy=dpdy(uv);
    let a=dpdx(p);
    let b=dpdy(p);
    let toEye=scene.eye.xyz-p;
    let dist=length(toEye);
    let mask=f.paint;
    if(id==9u) {
        return vec4f(windowColor(p,uv,mask),dist);
    }
    let v=toEye/max(dist,.0001);
    let ground=id==119u;
    let base=t.rgb*mask.rgb;
    var n=normalize(f.normal+vec3f(.00001));
    if(dot(n,v)<0.) {n=-n;}
    var rough=.59;
    var metal=.0;
    var wet=0.;
    var albedo=pow(max(vec3f(.012),base),vec3f(1.64))*1.28;
    let iron=texId==1u && uv.x<.5 && uv.y>.5;
    let weapon=texId==3u && uv.x>.5 && uv.y>.5;
    let glass=scopeGlass(id,uv);
    if (ground) {
        n=vec3f(0,0,1);
        wet=clamp(1.62-t.a*1.42,.15,1.);
        albedo=pow(t.rgb,vec3f(1.9))*vec3f(.23,.24,.25)*(.95-.48*wet);
        rough=mix(.57,.24,wet);
    } else if (texId==1u) {
        albedo=pow(t.rgb,vec3f(1.7))*(mask.rgb*.57+.08);
        rough=select(.59,.28,iron);
        metal=select(.055,.62,iron);
    } else if (id==121u || id==122u) {
        albedo=mask.rgb*.48+.012;
        rough=.32;metal=.7;
    } else if (glass) {
        albedo=vec3f(.009,.021,.036);
        rough=.16;
    } else if (weapon || overlay) {
        albedo=pow(max(base,vec3f(.018)),vec3f(1.25))*.75+vec3f(.024);
        metal=select(.2,.7,weapon);
        rough=select(.54,.29,weapon);
    }
    if (!glass && (ground||texId==1u||texId==3u) && dist<1400.) {
        // Texture-space slope transformed by the cotangent frame of the real mesh.
        // Use isotropic trilinear for finite differences; primary sample keeps 4x anisotropy.
        let size=vec2f(textureDimensions(surface));
        let dsx=dx*size;
        let dsy=dy*size;
        let footprint=max(1.,sqrt(max(dot(dsx,dsx),dot(dsy,dsy))));
        let lod=log2(footprint);
        let step=min(footprint,9.)/size;
        let x=textureSampleLevel(surface,isoRepeat,uv+vec2f(step.x,0),lod);
        let y=textureSampleLevel(surface,isoRepeat,uv+vec2f(0,step.y),lod);
        let slope=vec2f(luminance(t.rgb-x.rgb),luminance(t.rgb-y.rgb));
        let tx=cross(b,n);let ty=cross(n,a);
        let tangent=tx*dx.x+ty*dy.x;
        let bitangent=tx*dx.y+ty*dy.y;
        let gain=select(.88,1.16,ground)*(1.-wet*.88)*inverseSqrt(max(.0000001,max(dot(tangent,tangent),dot(bitangent,bitangent))));
        n=normalize(n+(slope.x*tangent+slope.y*bitangent)*gain);
        rough=clamp(rough+.12*(.5-t.g),.09,.93);
    }
    let sky=clamp(.5+.5*n.z,0.,1.);
    let ao=select(.55+.45*smoothstep(-3.,29.,p.z),clamp(mask.b*2.7,.28,1.),ground);
    let ndvRaw=clamp(dot(n,v),0.,1.);
    let ndv=max(ndvRaw,.025);
    let omv=1.-ndvRaw;
    let omv2=omv*omv;
    let rim=omv2*omv2;
    let r2=rough*rough;
    let a2=r2*r2;
    let k=(rough+1.)*(rough+1.)*.125;
    let gv=ndv*(1.-k)+k;
    let f0=mix(vec3f(.043),albedo,metal);
    let diff=(1.-metal)*albedo*.32;
    var color=albedo*(vec3f(.049,.052,.059)+vec3f(.106,.118,.139)*sky)*ao;
    if(dot(n,sun)>0.) {
        let shadeMoon=select(visibility(p,n),1.,overlay);
        color+=shadeFast(n,v,sun,a2,k,gv,f0,diff)*vec3f(1.02,1.18,1.34)*shadeMoon*ao;
    }
    color+=rim*blue*(.013+metal*.16)*sky;
    if (overlay) {
        let oa2=.01185921;
        let ok=.2211125;
        let ogv=ndv*(1.-ok)+ok;
        color+=shadeFast(n,v,vec3f(0.53159,0.08860,0.84169),oa2,ok,ogv,f0,diff)*vec3f(.65,.94,1.22);
    }
    // Point lights are evaluated per fragment, including on animated props.
    for(var i=0u;i<12u;i++){
        let lamp=scene.lamps[i];
        let d=lamp.xyz-p;
        let d2=dot(d,d);
        let u=d2*lamp.w;
        if(u<1.){
            let atten=1.-u;
            var flux=scene.power[i].rgb*atten*atten/(d2+196.);
            if(i==0u && !overlay){flux*=lampVisibility(p,n);}
            let l=d*inverseSqrt(max(d2,.0001));
            color+=(shadeFast(n,v,l,a2,k,gv,f0,diff)+albedo*.017)*flux*ao;
        }
    }
    if(ground){
        // The rougher joints sample a wider cone from the mirrored view.
        let q=f.clip.xy/scene.eye.ww;
        let pano=vec2f(q.x,q.y*scene.focus.w);
        let warp=n.xy*vec2f(.046,.22)/(1.+dist*.004);
        let mirror=textureSampleLevel(reflection,linear,clamp(pano+warp,vec2f(.005),vec2f(.995)),max(0.,rough*6.-1.)).rgb;
        let fresnel=.11+.49*omv2;
        color=mix(color,mirror,clamp(fresnel*(.25+wet),.03,.42));
    }
    if(glass) {color+=scopeReflection(n,v,mask.rgb);}
    if(id==8u) {color+=albedo*.24;}
    if(!overlay){
        let density=.00087+exp(-max(0.,p.z)*.012)*.00054;
        let fFog=1.-exp(-dist*density);
        color=mix(color,fog,fFog*.86);
        // Lit mist along the view ray, cut off by the first visible surface.
        for(var i=0u;i<8u;i++){
            let toLamp=scene.lamps[i].xyz-scene.eye.xyz;
            let proj=-dot(toLamp,v);
            if(proj<=0.){continue;}
            let along=min(proj,dist);
            let fall=max(0.,dot(toLamp,toLamp)+along*(along-2.*proj));
            color+=scene.power[i].rgb*(.00012/(fall+79.)+.00022973/(1351.3514+fall))*smoothstep(0.,70.,along);
        }
    }
    return vec4f(color,dist);
}
