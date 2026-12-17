@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
@group(0) @binding(2) var bloom: texture_2d<f32>;
struct Screen {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
}
@vertex fn screen(@builtin(vertex_index) i: u32) -> Screen {
    let v=vec2f(f32(i&1u)*2.,f32(i>>1u)*2.);
    return Screen(vec4f(v*vec2f(2,-2)+vec2f(-1,1),0,1),v);
}
@fragment fn copy(f:Screen) -> @location(0) vec4f {
    return textureSampleLevel(source,linear,f.uv,0);
}
@fragment fn bright(f:Screen) -> @location(0) vec4f {
    let d=.62/vec2f(textureDimensions(source));
    var sum=vec3f(0);
    for(var i=0;i<4;i++) {
        let v=vec2f(f32(i&1),f32(i>>1))*2.-1.;
        let c=textureSampleLevel(source,linear,f.uv+v*d,0).rgb;
        sum+=max(vec3f(0),c-.47);
    }
    return vec4f(min(vec3f(6),sum*.25),1);
}
fn glow(uv:vec2f,level:f32) -> vec3f {
    let d=exp2(level)*.62/vec2f(textureDimensions(bloom));
    return .25*(textureSampleLevel(bloom,linear,uv+d,level).rgb+
       textureSampleLevel(bloom,linear,uv-d,level).rgb+
       textureSampleLevel(bloom,linear,uv+d*vec2f(1,-1),level).rgb+
       textureSampleLevel(bloom,linear,uv+d*vec2f(-1,1),level).rgb);
}
@fragment fn lens(f:Screen) -> @location(0) vec4f {
    let tc=f.uv;
    let size=vec2f(textureDimensions(source));
    let px=1./size;
    let raw=textureSampleLevel(source,linear,tc,0);
    var c=raw.rgb;
    let z=raw.a;
    // Reject distant discontinuities. Contact occlusion is scene-space in radius.
    var occlusion=0.;
    let reach=clamp(7.*size.y/(z+1.),2.,16.);
    for(var i=0;i<10;i++){
        let angle=f32(i)*2.39996;
        let delta=vec2f(cos(angle),sin(angle))*(.15+.09*f32(i))*reach;
        let depth=textureSampleLevel(source,linear,tc+delta*px,0).a;
        let near=(z-depth)/max(1.,.04*z);
        occlusion+=smoothstep(.06,.68,near)*(1.-smoothstep(.8,4.,near));
    }
    c*=1.-.076*occlusion;
    let glowRgb=.16*glow(tc,.7)+.21*glow(tc,2.)+.31*glow(tc,3.8)+.39*glow(tc,5.);
    c+=glowRgb*.55;
    // Modest horizontal diffraction from very bright emitters.
    for(var i=-4;i<=4;i++) {
        c+=.005*textureSampleLevel(bloom,linear,tc+vec2f(.012*f32(i),0),1.).rgb;
    }
    let r=tc-.5;
    c*=.89-.86*dot(r,r);
    c=max(vec3f(0),c-.003);
    c=clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),vec3f(0),vec3f(1));
    let gray=dot(c,vec3f(.215,.71,.075));
    c=mix(c,vec3f(gray),.18);
    let grain=fract(52.982*fract(dot(f.pos.xy,vec2f(.06711056,.00583715))))-.5;
    return vec4f(pow(c,vec3f(.475))+grain*.013,1.);
}
