use super::*;
use wgpu::*;

pub(super) struct Pipelines {
    pub sky: RenderPipeline,
    pub meshes: Vec<RenderPipeline>,
    pub text: RenderPipeline,
    pub hud: RenderPipeline,
    pub hud_indexed: RenderPipeline,
}

const MESH: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 36,
    step_mode: VertexStepMode::Vertex,
    attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Unorm8x4],
};
const SKINNED_MESH: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 44,
    step_mode: VertexStepMode::Vertex,
    attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Unorm8x4],
};
const TANGENT_MESH: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 52,
    step_mode: VertexStepMode::Vertex,
    attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Unorm8x4],
};
const SKINNED_TANGENT_MESH: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 60,
    step_mode: VertexStepMode::Vertex,
    attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Unorm8x4],
};
const DRAW: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 80,
    step_mode: VertexStepMode::Instance,
    attributes: &vertex_attr_array![4=>Uint32x4,5=>Float32x4,6=>Float32x4,7=>Float32x4,8=>Float32x4],
};
const QUAD: VertexBufferLayout<'static> = VertexBufferLayout {
    array_stride: 36,
    step_mode: VertexStepMode::Instance,
    attributes: &vertex_attr_array![0=>Float32x4,1=>Float32x4,2=>Unorm8x4],
};

impl Pipelines {
    pub fn new(
        device: &Device,
        format: TextureFormat,
        globals: &BindGroupLayout,
        diffuse: &BindGroupLayout,
        with_depth: bool,
    ) -> Self {
        let layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("Game layout"),
            bind_group_layouts: &[globals, diffuse],
            push_constant_ranges: &[],
        });
        let module = device.create_shader_module(include_wgsl!("shaders.wgsl"));
        let build = |name: &str,
                     buffers: &[VertexBufferLayout],
                     topology,
                     cull: bool,
                     depth: bool,
                     alpha: bool| {
            device.create_render_pipeline(&RenderPipelineDescriptor {
                label: Some(name),
                layout: Some(&layout),
                vertex: VertexState {
                    module: &module,
                    entry_point: Some(&format!(
                        "{}_vertex",
                        if name == "text" || name == "hud_indexed" {
                            "hud"
                        } else {
                            name
                        }
                    )),
                    compilation_options: Default::default(),
                    buffers,
                },
                fragment: Some(FragmentState {
                    module: &module,
                    entry_point: Some(&format!("{name}_fragment")),
                    compilation_options: Default::default(),
                    targets: &[Some(ColorTargetState {
                        format,
                        blend: alpha.then_some(BlendState::ALPHA_BLENDING),
                        write_mask: ColorWrites::ALL,
                    })],
                }),
                primitive: PrimitiveState {
                    cull_mode: cull.then_some(Face::Back),
                    topology,
                    ..Default::default()
                },
                depth_stencil: with_depth.then_some(DepthStencilState {
                    format: DEPTH,
                    depth_write_enabled: depth && !alpha,
                    depth_compare: if depth {
                        CompareFunction::Less
                    } else {
                        CompareFunction::Always
                    },
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: Default::default(),
                multiview: None,
                cache: None,
            })
        };
        use PrimitiveTopology::*;
        Self {
            sky: build("sky", &[], TriangleList, false, false, false),
            meshes: (0..if with_depth { 24 } else { 0 })
                .map(|i| {
                    let layout = match i / 6 {
                        1 => SKINNED_MESH,
                        2 => TANGENT_MESH,
                        3 => SKINNED_TANGENT_MESH,
                        _ => MESH,
                    };
                    let j = i % 6;
                    let topology = if j % 3 == 2 { LineList } else { TriangleList };
                    build("mesh", &[layout, DRAW], topology, j % 3 == 0, true, j >= 3)
                })
                .collect(),
            text: build("text", &[QUAD], TriangleStrip, false, false, true),
            hud: build("hud", &[QUAD], TriangleStrip, false, false, true),
            hud_indexed: build("hud_indexed", &[QUAD], TriangleStrip, false, false, true),
        }
    }
}
