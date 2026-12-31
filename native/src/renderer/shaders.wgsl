// The first 128 bytes are exactly wasm-v1 SceneState.
struct Scene {
    view_proj: mat4x4f,
    camera: vec3f,
    flags: u32,
    sun: vec3f,
    near: f32,
    far: f32,
    top: u32,
    horizon: u32,
    fog: u32,
    sunlight: u32,
    ambient: u32,
    padding: vec2u,
    viewport: vec2f,
};

@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var sheet: texture_2d<f32>;
@group(1) @binding(1) var filtering: sampler;
@group(1) @binding(2) var palette: texture_2d<f32>;

struct Sky {
    @builtin(position) pos: vec4f,
    @location(0) altitude: f32,
}

@vertex fn sky_vertex(@builtin(vertex_index) n: u32) -> Sky {
    let p = vec2f(f32((n & 1u) * 4u), f32((n & 2u) * 2u)) - 1.0;
    return Sky(vec4f(p, 1.0, 1.0), p.y * 0.5 + 0.5);
}

@fragment fn sky_fragment(s: Sky) -> @location(0) vec4f {
    let factor = select(0.0, pow(saturate(s.altitude), 0.72), (scene.flags & 2u) != 0u);
    return vec4f(mix(unpack4x8unorm(scene.horizon).rgb, unpack4x8unorm(scene.top).rgb, factor), 1.0);
}

struct Vertex {
    @builtin(position) pos: vec4f,
    @location(0) world: vec3f,
    @location(1) normal: vec3f,
    @location(2) uv: vec2f,
    @location(3) color: vec4f,
    @location(4) @interpolate(flat) flags: u32,
}

@vertex fn mesh_vertex(
    @location(0) pos: vec3f,
    @location(1) normal: vec3f,
    @location(2) uv: vec2f,
    @location(3) color: vec4f,
    @location(4) info: vec4u,
    @location(5) a: vec4f,
    @location(6) b: vec4f,
    @location(7) c: vec4f,
    @location(8) d: vec4f,
) -> Vertex {
    let model = mat4x4f(a, b, c, d);
    let at = vec4f((model * vec4f(pos, 1.0)).xyz, 1.0);
    var clip = scene.view_proj * at;
    // Game projection matrices use OpenGL's [-w, w] clip depth.
    clip.z = 0.5 * (clip.z + clip.w);
    let tint = select(unpack4x8unorm(info.z), vec4f(1.0), info.z == 0u);
    return Vertex(clip, at.xyz, (model * vec4f(normal, 0.0)).xyz, uv, color * tint, info.y);
}

@fragment fn mesh_fragment(v: Vertex) -> @location(0) vec4f {
    var sampled: vec4f;
    if ((v.flags & 64u) != 0u) {
        let idx = clamp(i32(round(textureSample(sheet, filtering, v.uv).r * 255.0)), 0, 255);
        sampled = textureLoad(palette, vec2i(idx, 0), 0);
    } else {
        sampled = textureSample(sheet, filtering, v.uv);
    }
    let base = sampled * v.color;
    if ((v.flags & 16u) != 0u && base.a < 0.45) { discard; }

    var rgb = base.rgb;
    if ((v.flags & 2u) == 0u) {
        let n2 = dot(v.normal, v.normal);
        let n = select(vec3f(0.0, 1.0, 0.0), v.normal * inverseSqrt(n2), n2 > 1e-6);
        let light = unpack4x8unorm(scene.sunlight).rgb * max(0.0, dot(n, scene.sun));
        rgb *= light + unpack4x8unorm(scene.ambient).rgb * (0.88 + 0.2 * n.y);
    }
    if ((scene.flags & 1u) != 0u && (v.flags & 8u) == 0u && scene.far > scene.near) {
        let fog = saturate((distance(v.world, scene.camera) - scene.near) / (scene.far - scene.near));
        rgb = mix(rgb, unpack4x8unorm(scene.fog).rgb, fog * fog);
    }
    return vec4f(rgb, base.a);
}

struct Hud {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
    @location(1) color: vec4f,
}

@vertex fn hud_vertex(@builtin(vertex_index) n: u32, @location(0) rect: vec4f,
                      @location(1) uv: vec4f, @location(2) color: vec4f) -> Hud {
    let corner = vec2f(f32(n & 1u), f32(n >> 1u));
    let p = (rect.xy + corner * rect.zw) / scene.viewport;
    return Hud(vec4f(p * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0),
               mix(uv.xy, uv.zw, corner), color);
}

// Font rasterization produces coverage only. Keep sprites and color textures RGBA.
@fragment fn text_fragment(v: Hud) -> @location(0) vec4f {
    let coverage = textureSample(sheet, filtering, v.uv).r;
    return vec4f(v.color.rgb, v.color.a * coverage);
}

@fragment fn hud_fragment(v: Hud) -> @location(0) vec4f {
    return textureSample(sheet, filtering, v.uv) * v.color;
}

@fragment fn hud_indexed_fragment(v: Hud) -> @location(0) vec4f {
    let idx = clamp(i32(round(textureSample(sheet, filtering, v.uv).r * 255.0)), 0, 255);
    return textureLoad(palette, vec2i(idx, 0), 0) * v.color;
}
