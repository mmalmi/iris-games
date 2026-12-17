@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
@group(0) @binding(2) var bloom: texture_2d<f32>;
struct Screen {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
}
const SSAO_TAPS = array<vec2f, 10>(
    vec2f(0.150000,0.000000),
    vec2f(-0.176968,0.162118),
    vec2f(0.028848,-0.328737),
    vec2f(0.255548,0.333310),
    vec2f(-0.502205,-0.088826),
    vec2f(0.506248,-0.322045),
    vec2f(-0.179114,0.666347),
    vec2f(-0.359523,-0.692202),
    vec2f(0.817217,0.298422),
    vec2f(-0.887361,0.366320),
);
@vertex fn screen(@builtin(vertex_index) i: u32) -> Screen {
    let v=vec2f(f32(i&1u)*2.,f32(i>>1u)*2.);
    return Screen(vec4f(v*vec2f(2,-2)+vec2f(-1,1),0,1),v);
}
@fragment fn copy(f:Screen) -> @location(0) vec4f {
    return textureSampleLevel(source,linear,f.uv,0);
}
@fragment fn tent(f:Screen) -> @location(0) vec4f {
    let d=.62/vec2f(textureDimensions(source));
    return .25*(textureSampleLevel(source,linear,f.uv+d,0)+
        textureSampleLevel(source,linear,f.uv-d,0)+
        textureSampleLevel(source,linear,f.uv+vec2f(d.x,-d.y),0)+
        textureSampleLevel(source,linear,f.uv+vec2f(-d.x,d.y),0));
}
@fragment fn bright(f:Screen) -> @location(0) vec4f {
    let d=.62/vec2f(textureDimensions(source));
    let c0=max(vec3f(0),textureSampleLevel(source,linear,f.uv+d,0).rgb-.68);
    let c1=max(vec3f(0),textureSampleLevel(source,linear,f.uv-d,0).rgb-.68);
    let c2=max(vec3f(0),textureSampleLevel(source,linear,f.uv+vec2f(d.x,-d.y),0).rgb-.68);
    let c3=max(vec3f(0),textureSampleLevel(source,linear,f.uv+vec2f(-d.x,d.y),0).rgb-.68);
    return vec4f(min(vec3f(6),(c0+c1+c2+c3)*.25),1);
}
@fragment fn lens(f:Screen) -> @location(0) vec4f {
    let tc=f.uv;
    let raw=textureSampleLevel(source,linear,tc,0);
    var c=raw.rgb;
    let z=raw.a;
    // Reject distant discontinuities. Contact occlusion is scene-space in radius; skip sky.
    if (z<5000.) {
        let size=vec2f(textureDimensions(source));
        let stepPx=clamp(7.*size.y/(z+1.),2.,16.)/size;
        let invScale=1./max(1.,.04*z);
        var occlusion=0.;
        for(var i=0u;i<10u;i++){
            let depth=textureSampleLevel(source,linear,tc+SSAO_TAPS[i]*stepPx,0).a;
            let near=(z-depth)*invScale;
            occlusion+=smoothstep(.06,.68,near)*(1.-smoothstep(.8,4.,near));
        }
        c*=1.-.076*occlusion;
    }
    let glowRgb=.16*textureSampleLevel(bloom,linear,tc,.7).rgb
        +.21*textureSampleLevel(bloom,linear,tc,2.).rgb
        +.31*textureSampleLevel(bloom,linear,tc,3.8).rgb
        +.39*textureSampleLevel(bloom,linear,tc,5.).rgb;
    c+=glowRgb*.26;
    let r=tc-.5;
    c*=.89-.86*dot(r,r);
    c=max(vec3f(0),c-.003);
    c=clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),vec3f(0),vec3f(1));
    let gray=dot(c,vec3f(.215,.71,.075));
    c=mix(c,vec3f(gray),.18);
    let grain=fract(52.982*fract(dot(f.pos.xy,vec2f(.06711056,.00583715))))-.5;
    return vec4f(pow(c,vec3f(.475))+grain*.013,1.);
}
