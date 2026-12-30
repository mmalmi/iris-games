//! Decoder for the packed little-endian records in docs/wasm-v1.md.
//! Every guest span is checked before use, including pointers nested in commands.
use crate::frame::{Cue, Frame, Hud, Mesh, Texture};
use anyhow::{Context, Result, bail, ensure};

fn span(mem: &[u8], ptr: u32, len: usize, align: u32) -> Result<&[u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    ensure!(ptr.is_multiple_of(align), "Unaligned game buffer");
    mem.get(ptr as usize..)
        .and_then(|tail| tail.get(..len))
        .context("Game buffer outside memory")
}

// Only called on exact-sized records returned by span, take, or as_chunks.
fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn float(bytes: &[u8], at: usize) -> f32 {
    f32::from_bits(word(bytes, at))
}

fn words<const N: usize>(bytes: &[u8]) -> [u32; N] {
    std::array::from_fn(|i| word(bytes, i * 4))
}

fn take<'a>(input: &mut &'a [u8], len: usize) -> Result<&'a [u8]> {
    let (record, rest) = input
        .split_at_checked(len)
        .context("Truncated game command")?;
    *input = rest;
    Ok(record)
}

pub(super) fn header(mem: &[u8], at: usize) -> Result<[u32; 32]> {
    let h = words::<32>(span(mem, u32::try_from(at)?, 128, 8)?);
    ensure!(h[0] == 0x5741534d && h[1] == 1, "Invalid wasm-v1 header");
    span(mem, h[2], 128, 4)?;
    span(mem, h[3], 128, 4)?;
    for (index, max) in [
        (14, 1024 * 1024),
        (17, 1024 * 1024),
        (20, 4 * 1024 * 1024),
        (25, 1024 * 1024),
        (28, 1024 * 1024),
    ] {
        ensure!(h[index + 1] <= max, "Game buffer capacity exceeds limit");
        span(mem, h[index], h[index + 1] as usize, 4)?;
    }
    Ok(h)
}

pub(super) fn decode_into(mem: &[u8], base: usize, flags: u32, frame: &mut Frame) -> Result<()> {
    frame.clear();
    let h = header(mem, base)?;
    frame.flags = flags;
    ensure!(
        h[5] <= 1024 * 1024 && h[7] <= 16384,
        "Upload command buffer too large"
    );
    // Command limits alone do not account for overlapping or repeated uploads.
    let mut budget = 128 * 1024 * 1024;
    let take_budget = |budget: &mut usize, len: usize| -> Result<()> {
        ensure!(len <= *budget, "Frame upload budget exceeded");
        *budget -= len;
        Ok(())
    };
    let mut ops = span(mem, h[4], h[5] as usize, 4)?;
    while !ops.is_empty() {
        ensure!(frame.meshes.len() < 8192, "Too many mesh operations");
        let prefix = take(&mut ops, 8)?;
        let id = word(prefix, 4);
        ensure!((1..=32768).contains(&id), "Invalid mesh ID");
        let op = word(prefix, 0);
        let mesh = match op & 0xffff {
            1 => {
                let texture = op >> 16;
                let [flags, vp, vc, ip, ic] = words(take(&mut ops, 20)?);
                ensure!(
                    texture < 1024 && vc <= 1048576 && ic <= 3145728,
                    "Invalid mesh upload"
                );
                let stride = 36
                    + if flags & 32 != 0 { 8 } else { 0 }
                    + if flags & 64 != 0 { 16 } else { 0 };
                let vlen = vc as usize * stride;
                take_budget(&mut budget, vlen)?;
                let vertices = frame.copy_buf(span(mem, vp, vlen, 4)?);
                let ilen = ic as usize * 4;
                take_budget(&mut budget, ilen)?;
                let indices = frame.copy_buf(span(mem, ip, ilen, 4)?);
                ensure!(
                    indices
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .all(|i| u32::from_le_bytes(*i) < vc),
                    "Mesh index out of bounds"
                );
                Mesh::Upload {
                    id,
                    texture,
                    flags,
                    vertices,
                    indices,
                }
            }
            2 => Mesh::Delete(id),
            3 => {
                let tex_id = op >> 16;
                let [flags, vp, vc, ip, ic] = words(take(&mut ops, 20)?);
                ensure!(
                    tex_id < 1024
                        && ip < 1024
                        && vc <= 65536
                        && (vc == 0 || (1..=32768).contains(&ic)),
                    "Invalid instance group upload"
                );
                let ilen = vc as usize * 80;
                take_budget(&mut budget, ilen)?;
                let instances = frame.copy_buf(span(mem, vp, ilen, 4)?);
                Mesh::Instances {
                    group_id: id,
                    tex_id,
                    aux_id: ip,
                    target_mesh_id: ic,
                    flags,
                    instances,
                }
            }
            _ => bail!("Unknown mesh operation"),
        };
        frame.meshes.push(mesh);
    }
    const TEX_NEAREST: u32 = 1 << 0;
    const TEX_MIPMAP: u32 = 1 << 2;
    const TEX_INDEXED: u32 = 1 << 3;
    const TEX_BC7: u32 = 1 << 4;
    const TEX_ASTC_4X4: u32 = 1 << 5;
    const TEX_BC3: u32 = 1 << 6;
    const TEX_COMPRESSED_MASK: u32 = TEX_BC7 | TEX_ASTC_4X4 | TEX_BC3;
    let mut ops = span(mem, h[6], h[7] as usize, 4)?;
    while !ops.is_empty() {
        ensure!(frame.textures.len() < 1024, "Too many texture uploads");
        let [op, size, flags, ptr] = words(take(&mut ops, 16)?);
        let (id, width, height) = (op >> 16, size & 0xffff, size >> 16);
        let indexed = flags & TEX_INDEXED != 0;
        let comp_bits = flags & TEX_COMPRESSED_MASK;
        let compressed = comp_bits != 0;
        ensure!(
            op & 0xffff == 1
                && (1..1024).contains(&id)
                && (1..=8192).contains(&width)
                && (1..=8192).contains(&height)
                && (!indexed || (!compressed && flags & TEX_NEAREST != 0 && flags & TEX_MIPMAP == 0))
                && (!compressed
                    || (comp_bits.is_power_of_two()
                        && width >= 4
                        && height >= 4
                        && width.is_multiple_of(4)
                        && height.is_multiple_of(4))),
            "Invalid texture upload"
        );
        let (out_flags, rgba) = if indexed {
            let pixels = (width * height) as usize;
            let raw_len = 1024 + pixels;
            take_budget(&mut budget, raw_len)?;
            let src = span(mem, ptr, raw_len, 1)?;
            (flags, frame.copy_buf(src))
        } else if compressed {
            let comp_len = crate::renderer::image::compressed_bytes(width, height, flags & TEX_MIPMAP != 0);
            take_budget(&mut budget, comp_len)?;
            (flags, frame.copy_buf(span(mem, ptr, comp_len, 1)?))
        } else {
            let rgba_len = (width * height * 4) as usize;
            take_budget(&mut budget, rgba_len)?;
            (flags, frame.copy_buf(span(mem, ptr, rgba_len, 1)?))
        };
        frame.textures.push(Texture {
            id,
            width,
            height,
            flags: out_flags,
            rgba,
            mips: Vec::new(),
        });
    }

    ensure!(h[19] <= h[18], "Network outbox overflow");
    let net = span(mem, h[17], h[19] as usize, 4)?;
    let mut packets = net;
    let mut count = 0;
    while !packets.is_empty() {
        let header = take(&mut packets, 8)?;
        let len = (word(header, 4) & 0xffff) as usize;
        count += 1;
        ensure!(len <= 65000 && count <= 2048, "Invalid network frame");
        // As in readNetOutSlab, require the full payload. Older games may
        // omit trailing alignment bytes when there is no next packet.
        take(&mut packets, len)?;
        let padding = len.next_multiple_of(4) - len;
        packets = &packets[padding.min(packets.len())..];
    }
    frame.net.extend_from_slice(net);
    frame.net.resize(net.len().next_multiple_of(4), 0);
    ensure!(h[30] <= h[29], "Host IO outbox overflow");
    let io_out = span(mem, h[28], h[30] as usize, 4)?;
    let mut io_packets = io_out;
    let mut io_count = 0;
    while !io_packets.is_empty() {
        let hdr = take(&mut io_packets, 12)?;
        let len = word(hdr, 8) as usize;
        io_count += 1;
        ensure!(
            len <= 240 * 1024 && io_count <= 128,
            "Invalid host IO frame"
        );
        // As in parseIoOut on the web, the last request may omit its alignment bytes.
        take(&mut io_packets, len)?;
        let padding = len.next_multiple_of(4) - len;
        io_packets = &io_packets[padding.min(io_packets.len())..];
    }
    frame.io_out.extend_from_slice(io_out);
    frame.io_out.resize(io_out.len().next_multiple_of(4), 0);
    if h[23] > 0 {
        ensure!(
            h[23] <= 16384 && (8000..=48000).contains(&h[24]),
            "Invalid PCM audio"
        );
        let pcm = span(mem, h[22], h[23] as usize * 4, 2)?;
        #[cfg(target_endian = "little")]
        {
            frame.pcm.resize(h[23] as usize * 2, 0);
            bytemuck::cast_slice_mut::<i16, u8>(&mut frame.pcm).copy_from_slice(pcm);
        }
        #[cfg(not(target_endian = "little"))]
        frame.pcm.extend(
            pcm.as_chunks::<2>()
                .0
                .iter()
                .map(|p| i16::from_le_bytes([p[0], p[1]])),
        );
        frame.rate = h[24];
    }

    if flags & 1 != 0 {
        frame.scene = words(span(mem, h[3], 128, 4)?);
        let scene_flags = frame.scene[19];
        if scene_flags & 256 != 0 {
            let start = frame.scene[30];
            let size = frame.scene[31] as usize;
            let max_size = if scene_flags & 512 != 0 {
                super::lighting::MAX_GPU_UNIFORMS
                    + super::lighting::MAX_GPU_LIGHTS
                    + super::lighting::MAX_GPU_PALETTE
            } else {
                super::lighting::MAX_GPU_UNIFORMS
            };
            if size <= max_size && size.is_multiple_of(16) && start.is_multiple_of(4) {
                if let Ok(slice) = span(mem, start, size, 4) {
                    frame.uniforms.extend_from_slice(slice);
                }
            }
        }
        ensure!(
            h[9] <= 65536 && h[11] <= 1024 * 1024 && h[13] <= 128,
            "Frame command limit exceeded"
        );
        let draws = span(mem, h[8], h[9] as usize * 80, 4)?;
        #[cfg(target_endian = "little")]
        {
            frame.draws.resize(h[9] as usize, [0; 20]);
            bytemuck::cast_slice_mut::<[u32; 20], u8>(&mut frame.draws).copy_from_slice(draws);
        }
        #[cfg(not(target_endian = "little"))]
        frame
            .draws
            .extend(draws.as_chunks::<80>().0.iter().map(|d| words(d)));
        hud(mem, span(mem, h[10], h[11] as usize, 4)?, &mut frame.hud)?;
        let cues = span(mem, h[12], h[13] as usize * 20, 4)?;
        for c in cues.as_chunks::<20>().0 {
            let cue = Cue {
                kind: word(c, 0) & 0xffff,
                freq: float(c, 4),
                ms: float(c, 8),
                gain: float(c, 12),
                pan: float(c, 16),
            };
            ensure!(
                [cue.freq, cue.ms, cue.gain, cue.pan]
                    .iter()
                    .all(|v| v.is_finite()),
                "Invalid audio cue"
            );
            frame.cues.push(cue);
        }
    }
    Ok(())
}

fn hud(mem: &[u8], mut ops: &[u8], out: &mut Vec<Hud>) -> Result<()> {
    while !ops.is_empty() {
        ensure!(out.len() < 8192, "Too many HUD commands");
        let op = word(take(&mut ops, 4)?, 0);
        let xywh = |p: &[u8]| std::array::from_fn(|i| float(p, i * 4));
        out.push(match op & 0xffff {
            1 => {
                let p = take(&mut ops, 20)?;
                Hud::Rect {
                    xywh: xywh(p),
                    color: word(p, 16),
                }
            }
            2 => {
                let p = take(&mut ops, 40)?;
                let texture = op >> 16;
                ensure!(texture < 1024, "Invalid sprite texture");
                Hud::Sprite {
                    texture,
                    xywh: xywh(p),
                    uv: xywh(&p[16..]),
                    color: word(p, 32),
                }
            }
            3 => {
                let p = take(&mut ops, 24)?;
                let len = word(p, 20);
                ensure!(len <= 1024, "HUD text too long");
                let bytes = span(mem, word(p, 16), len as usize, 1)?;
                Hud::Text {
                    x: float(p, 0),
                    y: float(p, 4),
                    size: float(p, 8),
                    color: word(p, 12),
                    align: (op >> 16) as u8,
                    flags: (op >> 24) as u8,
                    text: String::from_utf8_lossy(bytes).into_owned(),
                }
            }
            4 => {
                let p = take(&mut ops, 16)?;
                Hud::Clip { xywh: xywh(p) }
            }
            _ => bail!("Unknown HUD command"),
        });
    }
    Ok(())
}

#[test]
fn network_outbox_matches_web_and_supplies_padding_to_transport() -> Result<()> {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/parity-vectors.json"))?;
    for v in vectors["networkOutbox"].as_array().unwrap() {
        let net = hex::decode(v["hex"].as_str().unwrap())?;
        let mut mem = vec![0u8; 128];
        mem[0..4].copy_from_slice(&0x5741534du32.to_le_bytes());
        mem[4] = 1;
        mem[68] = 128;
        mem[72] = net.len() as u8;
        mem[76] = net.len() as u8;
        mem.extend_from_slice(&net);
        let mut frame = Frame::default();
        let result = decode_into(&mem, 0, 0, &mut frame);
        assert_eq!(result.is_ok(), v["valid"].as_bool().unwrap(), "{v}");
        if result.is_ok() {
            assert_eq!(frame.net.len(), net.len().next_multiple_of(4));
            assert_eq!(&frame.net[..net.len()], net);
            assert!(frame.net[net.len()..].iter().all(|b| *b == 0));
        }
    }
    Ok(())
}

#[test]
fn the_last_host_request_may_omit_its_alignment_bytes_as_on_the_web() -> Result<()> {
    let request = |len: usize| {
        let mut r = vec![7, 0, 0, 0, 3, 0, 0, 0, len as u8, 0, 0, 0];
        r.extend(std::iter::repeat_n(b'x', len));
        r
    };
    let read = |io: &[u8]| -> Result<Vec<u8>> {
        let mut mem = vec![0u8; 128];
        mem[0..4].copy_from_slice(&0x5741534du32.to_le_bytes());
        mem[4] = 1;
        for (at, value) in [(112, 128), (116, io.len()), (120, io.len())] {
            mem[at..at + 4].copy_from_slice(&(value as u32).to_le_bytes());
        }
        mem.extend_from_slice(io);
        let mut frame = Frame::default();
        decode_into(&mem, 0, 0, &mut frame)?;
        Ok(frame.io_out)
    };
    let mut two = request(6);
    two.extend([0, 0]);
    two.extend(request(5));
    let read_two = read(&two)?;
    assert_eq!(&read_two[..two.len()], two);
    assert_eq!(read_two.len(), two.len().next_multiple_of(4));
    // A request that is cut off is still an error.
    let whole = request(5);
    assert!(read(&whole[..whole.len() - 1]).is_err());
    Ok(())
}

#[test]
fn mesh_op_instances_decodes_and_validates_bounds() -> Result<()> {
    let mut mem = vec![0u8; 4096];
    let put = |m: &mut [u8], at: usize, v: u32| m[at..at + 4].copy_from_slice(&v.to_le_bytes());
    put(&mut mem, 0, 0x5741534d);
    put(&mut mem, 4, 1);
    put(&mut mem, 8, 256); // input
    put(&mut mem, 12, 512); // scene
    put(&mut mem, 16, 1024); // mesh_ops_ptr
    put(&mut mem, 20, 28); // mesh_ops_len

    // MESH_OP_INSTANCES (op=3, texId=5) for groupId=9, flags=4096, 2 instances at 2048, auxId=7, targetMeshId=3
    put(&mut mem, 1024, 3 | (5 << 16));
    put(&mut mem, 1028, 9);
    put(&mut mem, 1032, 4096);
    put(&mut mem, 1036, 2048);
    put(&mut mem, 1040, 2);
    put(&mut mem, 1044, 7);
    put(&mut mem, 1048, 3);
    put(&mut mem, 2048, 2.5f32.to_bits());

    let mut frame = Frame::default();
    decode_into(&mem, 0, 0, &mut frame)?;
    assert_eq!(frame.meshes.len(), 1);
    match &frame.meshes[0] {
        Mesh::Instances {
            group_id,
            tex_id,
            aux_id,
            target_mesh_id,
            flags,
            instances,
        } => {
            assert_eq!(*group_id, 9);
            assert_eq!(*tex_id, 5);
            assert_eq!(*aux_id, 7);
            assert_eq!(*target_mesh_id, 3);
            assert_eq!(*flags, 4096);
            assert_eq!(instances.len(), 160);
        }
        other => panic!("Expected Mesh::Instances, got {other:?}"),
    }

    // Invalid target_mesh_id = 0 with non-zero instance count must fail
    put(&mut mem, 1048, 0);
    assert!(decode_into(&mem, 0, 0, &mut frame).is_err());
    Ok(())
}
