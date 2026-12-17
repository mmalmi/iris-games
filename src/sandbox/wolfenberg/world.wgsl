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
    @location(5) local: vec3f,
}
const sun = vec3f(-0.601,0.461,0.653);
const blue = vec3f(.34,.61,.8);
fn moonSpace(p: vec3f) -> vec3f {
    let v = p-scene.focus.xyz;
    let u = normalize(cross(sun,vec3f(0,0,1)));
    return vec3f(dot(v,u)/810.,dot(v,cross(sun,u))/810.,.5-dot(v,sun)/2600.);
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
    let uv=q.xy*vec2f(.5,-.5)+.5;
    let fade=1.-smoothstep(.76,.99,max(abs(q.x),abs(q.y)));
    var sum=0.;
    for(var i=0;i<8;i++){
        let a=f32(i)*2.39996;
        let delta=vec2f(cos(a),sin(a))*(.0011+.00042*f32(i));
        sum+=textureSampleCompareLevel(lampShadow,compare,uv+delta,q.z-.0005);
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
    return Fragment(c,world.xyz*scale,(basis*(v.normal*inv))*scale,v.uv,v.paint*o.tint,o.info,v.pos);
}

fn visibility(p: vec3f,n: vec3f) -> f32 {
    let s = moonSpace(p+n*1.1);
    let uv = s.xy*vec2f(.5,-.5)+.5;
    let feather = 1.-smoothstep(.88,.995,max(abs(s.x),abs(s.y)));
    var light = 0.;
    for(var i=0;i<4;i++) {
        let v = vec2f(f32(i&1),f32(i>>1))-.5;
        light += textureSampleCompareLevel(shadows,compare,uv+v*.00084,s.z-.0005);
    }
    return mix(1.,.25*light,feather);
}
fn luminance(c:vec3f) -> f32 {return dot(c,vec3f(.22,.71,.07));}
fn saturate3(c:vec3f) -> vec3f {return clamp(c,vec3f(0),vec3f(1));}
fn noise(x:vec2f) -> f32 {
    let p=fract(x.xyx*vec3f(.1031,.11369,.13787));
    let q=p+dot(p,p.yzx+19.19);
    return fract((q.x+q.y)*q.z);
}
// GGX microfacet lobe with Schlick Fresnel and Smith masking.
fn shade(n:vec3f,v:vec3f,l:vec3f,rough:f32,metal:f32,albedo:vec3f) -> vec3f {
    let h = normalize(v+l);
    let ndl = max(dot(n,l),0.);
    let ndv = max(dot(n,v),.025);
    let ndh = max(dot(n,h),0.);
    let vdh = max(dot(v,h),0.);
    let a2 = rough*rough*rough*rough;
    let f = ndh*ndh*(a2-1.)+1.;
    let spec = a2/max(3.14159*f*f,.00002);
    let k = (rough+1.)*(rough+1.)*.125;
    let geom = .25/((ndl*(1.-k)+k)*(ndv*(1.-k)+k));
    let f0 = mix(vec3f(.043),albedo,metal);
    let fr = f0+(1.-f0)*pow(1.-vdh,5.);
    return ndl*((1.-metal)*albedo*.32 + min(vec3f(4.),fr*spec*geom));
}

@fragment fn fragment(f:Fragment) -> @location(0) vec4f {
    let id=f.info.x;
    let texId=f.info.y;
    let overlay=f.info.w==2u;
    let translucent=f.info.w==1u;
    let p=f.pos;
    let uv=f.uv;
    let t=textureSample(surface,linear,uv);
    let dx=dpdx(uv);
    let dy=dpdy(uv);
    let a=dpdx(p);
    let b=dpdy(p);
    let mirrored=f.info.z==1u;
    let eye=scene.eye.xyz*vec3f(1,1,select(1.,-1.,mirrored));
    let v=normalize(eye-p);
    let dist=length(eye-p);
    let ground=id==119u;
    let mask=f.paint;
    let base=t.rgb*mask.rgb;
    let fog=vec3f(.037,.046,.054);
    if(id==7u){
        let sky=pow(t.rgb,vec3f(1.72))*vec3f(.54,.57,.56);
        return vec4f(mix(sky,vec3f(dot(sky,vec3f(.21,.72,.07))),.34)+fog*.14,6000);
    }
    if (translucent) {
        var glow=base*base;
        var alpha=mask.a*t.a;
        if (id==12u) {glow*=1.32;alpha*=.54;}
        if (id==116u) {glow*=2.0;alpha*=.11;}
        if (id==10u) {glow*=1.1;alpha*=.22;}
        if (id==117u || id==11u) {glow*=1.1;alpha*=.21;}
        if (id==20u) {glow*=vec3f(.54,.82,1.04);alpha*=.5;}
        if (id==21u) {glow*=.46;}
        if (id==17u || id==22u) {glow*=2.6;}
        if (id==120u) {glow*=2.;alpha*=.43;}
        return vec4f(glow,alpha);
    }
    if(id==9u) {
        // Glass, with a bright centre and a cooler, grimy edge under the frame.
        let border=max(abs(uv.x-.5),abs(uv.y-.5))*2.;
        let flecks=.965+.07*noise(floor(p.xz*1.9)+p.y);
        let glass=mask.rgb*mask.rgb*flecks*(.68-.45*pow(border,4.));
        // A small flame behind the pane. Cold and shuttered windows stay dark.
        let wick=vec2f(uv.x-.5,uv.y-.54)*vec2f(10.,5.);
        let fuel=smoothstep(.72,.93,mask.r)*smoothstep(.45,.69,mask.g);
        let col=glass+vec3f(2.6,1.66,.62)*fuel*exp(-dot(wick,wick));
        return vec4f(col,dist);
    }
    var n=normalize(f.normal+vec3f(.00001));
    if(dot(n,v)<0.) {n=-n;}
    var rough=.59;
    var metal=.0;
    var wet=0.;
    var albedo=pow(max(vec3f(.012),base),vec3f(1.64))*1.28;
    let iron=texId==1u && uv.x<.5 && uv.y>.5;
    let weapon=texId==3u && uv.x>.5 && uv.y>.5;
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
    } else if (weapon || overlay) {
        albedo=pow(max(base,vec3f(.018)),vec3f(1.25))*.75+vec3f(.024);
        metal=select(.2,.7,weapon);
        rough=select(.54,.29,weapon);
    }
    if (ground||texId==1u||texId==3u) {
        // Texture-space slope transformed by the cotangent frame of the real mesh.
        let size=vec2f(textureDimensions(surface));
        let footprint=max(1.,max(length(dx*size),length(dy*size)));
        let step=clamp(footprint,1.,9.)/size;
        let x=textureSampleGrad(surface,linear,uv+vec2f(step.x,0),dx,dy);
        let y=textureSampleGrad(surface,linear,uv+vec2f(0,step.y),dx,dy);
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
    let shadeMoon=select(visibility(p,n),1.,overlay);
    let rim=pow(1.-clamp(dot(n,v),.0,1.),4.);
    var color=albedo*(vec3f(.049,.052,.059)+vec3f(.106,.118,.139)*sky)*ao;
    color+=shade(n,v,sun,rough,metal,albedo)*vec3f(1.02,1.18,1.34)*shadeMoon*ao;
    color+=rim*blue*(.013+metal*.16)*sky;
    if (overlay) {
        color+=shade(n,v,normalize(vec3f(.6,.1,.95)),.33,metal,albedo)*vec3f(.65,.94,1.22);
    }
    // Point lights are evaluated per fragment, including on animated props.
    for(var i=0u;i<12u;i++){
        let lamp=scene.lamps[i];
        let d=lamp.xyz-p;
        let d2=dot(d,d);
        if(d2<lamp.w*lamp.w){
            let atten=1.-d2/(lamp.w*lamp.w);
            var flux=scene.power[i].rgb*atten*atten/(d2+196.);
            if(i==0u && !overlay){flux*=lampVisibility(p,n);}
            let l=normalize(d);
            color+=(shade(n,v,l,rough,metal,albedo)+albedo*.017)*flux*ao;
        }
    }
    if(ground){
        // The rougher joints sample a wider cone from the mirrored view.
        let q=f.clip.xy/scene.eye.ww;
        let pano=vec2f(q.x,q.y*scene.focus.w);
        let warp=n.xy*vec2f(.046,.22)/(1.+dist*.004);
        let mirror=textureSampleLevel(reflection,linear,clamp(pano+warp,vec2f(.005),vec2f(.995)),rough*6.).rgb;
        let fresnel=.11+.49*pow(1.-clamp(dot(v,n),0.,1.),2.);
        color=mix(color,mirror,clamp(fresnel*(.25+wet),.03,.42));
    }
    if(id==8u) {color+=albedo*.24;}
    if(!overlay){
        let density=.00087+exp(-max(0.,p.z)*.012)*.00054;
        let fFog=1.-exp(-dist*density);
        color=mix(color,fog,fFog*.86);
        // Lit mist along the view ray, cut off by the first visible surface.
        if(!mirrored) {
            for(var i=0u;i<8u;i++){
                let toLamp=scene.lamps[i].xyz-eye;
                let along=clamp(dot(toLamp,-v),0.,dist);
                let delta=toLamp+v*along;
                let fall=dot(delta,delta);
                color+=scene.power[i].rgb*(.00012/(fall+79.)+.00000017/(1.+fall*.00074))*smoothstep(0.,70.,along);
            }
        }
    }
    return vec4f(color,dist);
}
