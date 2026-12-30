//! Parser and validator for optional `iris.gpu.v1` custom sections.
//! Mirrors `src/sandbox/lighting.ts` so desktop, Android, and web enforce
//! identical WGSL safety rules.
use crate::package::MAX_MODULE;
use serde::Deserialize;
use wasmparser::{Parser, Payload};

pub const DEFAULT_GPU_UNIFORMS: usize = 4096;
/// Exact 64 KiB WebGPU minimum maxUniformBufferBindingSize minus the 80 B host header.
pub const MAX_GPU_UNIFORMS: usize = 65456;
pub const DEFAULT_GPU_LIGHTS: usize = 1024;
pub const MAX_GPU_LIGHTS: usize = 65536;
pub const MAX_GPU_PALETTE: usize = 1024 * 1024;
pub const MAX_MATERIAL_SHADERS: usize = 15;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MaterialStage {
    Solid,
    Cutout,
    Mist,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MaterialShader {
    pub name: String,
    pub stage: MaterialStage,
    pub fragment: String,
    pub vertex: Option<String>,
    pub skin_vertex: Option<String>,
    pub wgsl: Option<String>,
    pub lean: bool,
    pub tier_variants: bool,
    pub tangent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameShaders {
    pub world: String,
    pub lens: String,
    pub reflection: bool,
    pub local_shadow: bool,
    pub cutout_shadow: bool,
    pub field: bool,
    pub skinning: bool,
    pub aux_texture: bool,
    pub gbuffer: bool,
    pub post_scene: bool,
    pub lights: bool,
    pub lamp_shadow: bool,
    pub lamps: u32,
    pub uniform_bytes: usize,
    pub lights_bytes: usize,
    pub temporal: bool,
    pub gi_half: bool,
    pub cloud_half: bool,
    pub sky_wgsl: Option<String>,
    pub cutout_prepass_wgsl: Option<String>,
    pub lamp_cull: bool,
    pub cutout_solid: bool,
    pub cutout_prepass: bool,
    pub split_solid: bool,
    pub lean_variants: bool,
    pub tier_variants: bool,
    pub materials: Vec<MaterialShader>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMaterialShader {
    name: String,
    stage: String,
    fragment: String,
    #[serde(default)]
    vertex: Option<String>,
    #[serde(default)]
    skin_vertex: Option<String>,
    #[serde(default)]
    wgsl: Option<String>,
    #[serde(default)]
    lean: bool,
    #[serde(default)]
    tier_variants: Option<bool>,
    #[serde(default)]
    tangent: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawShaders {
    world: Option<String>,
    lens: Option<String>,
    #[serde(default)]
    reflection: bool,
    #[serde(default)]
    local_shadow: bool,
    #[serde(default)]
    cutout_shadow: bool,
    #[serde(default)]
    field: bool,
    #[serde(default)]
    skinning: bool,
    #[serde(default)]
    aux_texture: bool,
    #[serde(default)]
    gbuffer: bool,
    #[serde(default)]
    post_scene: bool,
    #[serde(default)]
    lights: bool,
    #[serde(default)]
    lamp_shadow: bool,
    #[serde(default)]
    lamps: Option<serde_json::Value>,
    #[serde(default)]
    uniform_bytes: Option<usize>,
    #[serde(default)]
    lights_bytes: Option<usize>,
    #[serde(default)]
    temporal: bool,
    #[serde(default)]
    gi_half: bool,
    #[serde(default)]
    cloud_half: bool,
    #[serde(default)]
    sky_wgsl: Option<String>,
    #[serde(default)]
    cutout_prepass_wgsl: Option<String>,
    #[serde(default)]
    lamp_cull: bool,
    #[serde(default)]
    cutout_solid: bool,
    #[serde(default)]
    cutout_prepass: bool,
    #[serde(default)]
    split_solid: bool,
    #[serde(default)]
    lean_variants: bool,
    #[serde(default)]
    tier_variants: bool,
    #[serde(default)]
    materials: Option<Vec<RawMaterialShader>>,
}

fn valid_material_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_wgsl_entry(entry: &str) -> bool {
    let bytes = entry.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn strip_wgsl_comments(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            out.push(' ');
        } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
        } else {
            let ch = source[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Only the fixed, read-only rendering ABI is available. Reject compute
/// stages, extensions, atomics, and unbounded `while`/`loop` constructs up front.
pub fn bounded_shader(source: &str) -> Option<String> {
    if source.is_empty() {
        return None;
    }
    let clean = strip_wgsl_comments(source);
    let bytes = clean.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let start = j;
            while j < bytes.len() && is_ident(bytes[j]) {
                j += 1;
            }
            let attr = &clean[start..j];
            if attr == "compute" || attr == "workgroup_size" {
                return None;
            }
            i = j.max(i + 1);
            continue;
        }
        if is_ident(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_ident(bytes[i]) {
                i += 1;
            }
            let word = &clean[start..i];
            if matches!(word, "while" | "loop" | "enable" | "requires")
                || word.starts_with("atomic")
            {
                return None;
            }
            continue;
        }
        i += 1;
    }
    Some(source.to_string())
}

/// Extract optional `iris.gpu.v1` shader JSON from a WASM module without
/// compiling or instantiating it. Duplicate or malformed sections return `None`.
pub fn game_shaders(wasm: &[u8]) -> Option<GameShaders> {
    if wasm.len() > MAX_MODULE {
        return None;
    }
    let mut found: Option<&[u8]> = None;
    let mut sections = 0usize;
    for payload in Parser::new(0).parse_all(wasm) {
        let payload = payload.ok()?;
        if payload.as_section().is_some() {
            sections += 1;
            if sections > 256 {
                return None;
            }
        }
        if let Payload::CustomSection(reader) = payload
            && reader.name() == "iris.gpu.v1"
        {
            if found.is_some() || reader.data().len() > MAX_MODULE {
                return None;
            }
            found = Some(reader.data());
        }
    }
    let data = found?;
    let text = std::str::from_utf8(data).ok()?;
    let raw: RawShaders = serde_json::from_str(text).ok()?;
    let uniform_bytes = match raw.uniform_bytes {
        None => DEFAULT_GPU_UNIFORMS,
        Some(n) if (16..=MAX_GPU_UNIFORMS).contains(&n) && n.is_multiple_of(16) => n,
        Some(_) => return None,
    };
    let lights_bytes = match raw.lights_bytes {
        None => DEFAULT_GPU_LIGHTS,
        Some(n) if (16..=MAX_GPU_LIGHTS).contains(&n) && n.is_multiple_of(16) => n,
        Some(_) => return None,
    };
    let lamps = raw
        .lamps
        .as_ref()
        .and_then(|v| v.as_f64())
        .and_then(|v| (v.is_finite() && v >= 1.0).then_some(v.floor() as u32))
        .unwrap_or(1)
        .clamp(1, 4);
    let mut materials = Vec::new();
    if let Some(raw_mats) = raw.materials {
        if raw_mats.len() > MAX_MATERIAL_SHADERS {
            return None;
        }
        for m in raw_mats {
            if !valid_material_name(&m.name) || !valid_wgsl_entry(&m.fragment) {
                return None;
            }
            let stage = match m.stage.as_str() {
                "solid" => MaterialStage::Solid,
                "cutout" => MaterialStage::Cutout,
                "mist" => MaterialStage::Mist,
                _ => return None,
            };
            if let Some(v) = m.vertex.as_deref()
                && !valid_wgsl_entry(v)
            {
                return None;
            }
            if let Some(sv) = m.skin_vertex.as_deref()
                && !valid_wgsl_entry(sv)
            {
                return None;
            }
            let wgsl = match m.wgsl {
                None => None,
                Some(src) => Some(bounded_shader(&src)?),
            };
            materials.push(MaterialShader {
                name: m.name,
                stage,
                fragment: m.fragment,
                vertex: m.vertex,
                skin_vertex: m.skin_vertex,
                wgsl,
                lean: m.lean,
                tier_variants: m.tier_variants.unwrap_or(raw.tier_variants),
                tangent: m.tangent,
            });
        }
    }
    let sky_wgsl = match raw.sky_wgsl {
        None => None,
        Some(src) => Some(bounded_shader(&src)?),
    };
    let cutout_prepass_wgsl = match raw.cutout_prepass_wgsl {
        None => None,
        Some(src) => Some(bounded_shader(&src)?),
    };
    Some(GameShaders {
        world: bounded_shader(raw.world.as_deref()?)?,
        lens: bounded_shader(raw.lens.as_deref()?)?,
        reflection: raw.reflection,
        local_shadow: raw.local_shadow,
        cutout_shadow: raw.cutout_shadow,
        field: raw.field,
        skinning: raw.skinning,
        aux_texture: raw.aux_texture,
        gbuffer: raw.gbuffer,
        post_scene: raw.post_scene,
        lights: raw.lights,
        lamp_shadow: raw.lamp_shadow,
        lamps,
        uniform_bytes,
        lights_bytes,
        temporal: raw.temporal,
        gi_half: raw.gi_half,
        cloud_half: raw.cloud_half,
        sky_wgsl,
        cutout_prepass_wgsl,
        lamp_cull: raw.lamp_cull,
        cutout_solid: raw.cutout_solid,
        cutout_prepass: raw.cutout_prepass && raw.cutout_solid,
        split_solid: raw.split_solid,
        lean_variants: raw.lean_variants,
        tier_variants: raw.tier_variants,
        materials,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack(json: &str) -> Vec<u8> {
        let mut section = vec![11u8];
        section.extend_from_slice(b"iris.gpu.v1");
        section.extend_from_slice(json.as_bytes());
        let mut leb = Vec::new();
        let mut n = section.len();
        loop {
            let mut b = (n & 0x7f) as u8;
            n >>= 7;
            if n != 0 {
                b |= 0x80;
            }
            leb.push(b);
            if n == 0 {
                break;
            }
        }
        let mut out = vec![0, b'a', b's', b'm', 1, 0, 0, 0, 0];
        out.extend_from_slice(&leb);
        out.extend_from_slice(&section);
        out
    }

    #[test]
    fn parses_bounded_shaders_and_rejects_compute_and_loops() {
        let ok = pack(
            r#"{"world":"fn f(){ for(var i=0u;i<4u;i++){} }","lens":"fn g(){}","reflection":true,"skinning":true,"auxTexture":true}"#,
        );
        let parsed = game_shaders(&ok).expect("valid iris.gpu.v1");
        assert!(
            parsed.reflection
                && parsed.skinning
                && parsed.aux_texture
                && !parsed.field
                && !parsed.gbuffer
                && !parsed.post_scene
                && !parsed.lights
        );
        let next_gen = pack(
            r#"{"world":"fn f(){}","lens":"fn g(){}","gbuffer":true,"postScene":true,"lights":true}"#,
        );
        let parsed_next = game_shaders(&next_gen).expect("valid next-gen iris.gpu.v1");
        assert!(parsed_next.gbuffer && parsed_next.post_scene && parsed_next.lights);
        assert_eq!(parsed_next.lamps, 1);
        assert!(!parsed_next.cutout_prepass);
        assert!(!parsed_next.split_solid);
        assert!(!parsed_next.lean_variants);
        assert_eq!(parsed_next.uniform_bytes, DEFAULT_GPU_UNIFORMS);
        assert_eq!(parsed_next.lights_bytes, DEFAULT_GPU_LIGHTS);
        let lean = pack(r#"{"world":"fn f(){}","lens":"fn g(){}","leanVariants":true}"#);
        assert!(game_shaders(&lean).expect("valid leanVariants").lean_variants);
        // cutoutPrepass requires cutoutSolid to be active.
        let cp_only = pack(r#"{"world":"fn f(){}","lens":"fn g(){}","cutoutPrepass":true}"#);
        assert!(!game_shaders(&cp_only).unwrap().cutout_prepass);
        let cp_both = pack(
            r#"{"world":"fn f(){}","lens":"fn g(){}","cutoutSolid":true,"cutoutPrepass":true}"#,
        );
        assert!(game_shaders(&cp_both).unwrap().cutout_prepass);
        for (raw_lamps, expected) in [("4", 4), ("9", 4), ("0", 1), (r#""x""#, 1), ("2.9", 2)] {
            let p = pack(&format!(
                r#"{{"world":"fn f(){{}}","lens":"fn g(){{}}","lampShadow":true,"lamps":{raw_lamps},"splitSolid":true}}"#
            ));
            let parsed_l = game_shaders(&p).expect("valid lamps/splitSolid");
            assert_eq!(parsed_l.lamps, expected, "lamps={raw_lamps}");
            assert!(parsed_l.split_solid);
        }
        let wide = pack(r#"{"world":"fn f(){}","lens":"fn g(){}","uniformBytes":65456,"lightsBytes":65536}"#);
        let parsed_wide = game_shaders(&wide).expect("64 KiB uniforms and lights");
        assert_eq!(parsed_wide.uniform_bytes, 65456);
        assert_eq!(parsed_wide.lights_bytes, 65536);
        let compact = pack(r#"{"world":"fn f(){}","lens":"fn g(){}","uniformBytes":256,"lightsBytes":128}"#);
        let parsed_compact = game_shaders(&compact).expect("compact uniforms and lights");
        assert_eq!(parsed_compact.uniform_bytes, 256);
        assert_eq!(parsed_compact.lights_bytes, 128);
        for bad_u in ["0", "8", "24", "65472", "-16", "4096.5", r#""8192""#, "true"] {
            let p = pack(&format!(r#"{{"world":"fn f(){{}}","lens":"fn g(){{}}","uniformBytes":{bad_u}}}"#));
            assert!(game_shaders(&p).is_none(), "expected rejection for uniformBytes={bad_u}");
        }
        for bad_l in ["0", "8", "24", "65552", "-16", "1024.5", r#""1024""#, "true"] {
            let p = pack(&format!(r#"{{"world":"fn f(){{}}","lens":"fn g(){{}}","lightsBytes":{bad_l}}}"#));
            assert!(game_shaders(&p).is_none(), "expected rejection for lightsBytes={bad_l}");
        }
        for bad in [
            "fn f(){ while(true){} }",
            "fn f(){ loop {} }",
            "fn f(){ /* // */ loop {} }",
            "enable f16; fn f(){}",
            "var x: atomic<u32>;",
            "@compute @workgroup_size(1) fn work(){}",
        ] {
            assert!(bounded_shader(bad).is_none(), "expected rejection for {bad}");
        }
        // Duplicate section must be rejected.
        let mut dup = ok.clone();
        dup.extend_from_slice(&ok[8..]);
        assert!(game_shaders(&dup).is_none());

        // Named material pipelines validate WGSL safety, stage, and count limit.
        let mats = pack(
            r#"{"world":"fn f(){}","lens":"fn g(){}","tierVariants":true,"materials":[{"name":"ocean","stage":"mist","fragment":"oceanFrag","wgsl":"fn oceanFrag(){}","lean":true},{"name":"hero","stage":"solid","fragment":"heroFrag","skinVertex":"heroSkin","tangent":true}]}"#,
        );
        let parsed_mats = game_shaders(&mats).expect("valid named materials");
        assert_eq!(parsed_mats.materials.len(), 2);
        assert_eq!(parsed_mats.materials[0].stage, MaterialStage::Mist);
        assert!(parsed_mats.materials[0].lean && parsed_mats.materials[0].tier_variants);
        assert!(parsed_mats.materials[1].tangent);
        assert_eq!(parsed_mats.materials[1].skin_vertex.as_deref(), Some("heroSkin"));
        let bad_mat = pack(
            r#"{"world":"fn f(){}","lens":"fn g(){}","materials":[{"name":"bad","stage":"solid","fragment":"f","wgsl":"fn f(){ loop {} }"}]}"#,
        );
        assert!(game_shaders(&bad_mat).is_none());
    }
}
