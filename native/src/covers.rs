//! Artwork supplied by a listing can identify a block, never a network endpoint.
//! Decode and downsize before handing any picture to the platform image view.
use crate::store::Reader;
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use hashtree_core::{Cid, decrypt_object, nhash_decode, nhash_encode_full};
use image::{ImageFormat, ImageReader};
use std::io::Cursor;
use std::time::Duration;

/// Decode a bounded PNG/WebP/JPEG byte slice into tightly packed RGBA8 pixels.
pub fn decode_png_rgba(data: &[u8]) -> Result<(u32, u32, Vec<u8>)> {
    let mut decoder = ImageReader::new(Cursor::new(data)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(32 * 1024 * 1024);
    decoder.limits(limits);
    let rgba = decoder.decode()?.to_rgba8();
    let (w, h) = rgba.dimensions();
    Ok((w, h, rgba.into_raw()))
}

/// Decode a base64-encoded cover thumbnail from `app::resolve` into RGBA8 pixels,
/// optionally applying an antialiased rounded-corner alpha mask.
pub fn decode_cover_rgba(base64_png: &str, corner_radius: u32) -> Option<(u32, u32, Vec<u8>)> {
    let bytes = STANDARD.decode(base64_png).ok()?;
    let (w, h, mut rgba) = decode_png_rgba(&bytes).ok()?;
    if w == 0 || h == 0 {
        return None;
    }
    if corner_radius > 0 {
        apply_rounded_corners(&mut rgba, w, h, corner_radius as f32);
    }
    Some((w, h, rgba))
}

fn apply_rounded_corners(rgba: &mut [u8], w: u32, h: u32, radius: f32) {
    let r = radius.min(w.min(h) as f32 * 0.5);
    if r <= 0.5 {
        return;
    }
    let wf = w as f32;
    let hf = h as f32;
    for y in 0..h {
        let py = y as f32 + 0.5;
        let dy = if py < r {
            r - py
        } else if py > hf - r {
            py - (hf - r)
        } else {
            continue;
        };
        let row = (y * w * 4) as usize;
        for x in 0..w {
            let px = x as f32 + 0.5;
            let dx = if px < r {
                r - px
            } else if px > wf - r {
                px - (wf - r)
            } else {
                continue;
            };
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > r + 0.5 {
                rgba[row + (x as usize) * 4 + 3] = 0;
            } else if dist > r - 0.5 {
                let cov = (r + 0.5 - dist).clamp(0.0, 1.0);
                let idx = row + (x as usize) * 4 + 3;
                rgba[idx] = (f32::from(rgba[idx]) * cov).round() as u8;
            }
        }
    }
}

pub(crate) fn artwork_cid(url: &str) -> Option<Cid> {
    if let Some(value) = url.strip_prefix("htree://") {
        if value.len() > 132 || !value.starts_with("nhash1") {
            return None;
        }
        let decoded = nhash_decode(value).ok()?;
        let key = decoded.decrypt_key?;
        if key.mode().is_randomized() || nhash_encode_full(&decoded).ok()? != value {
            return None;
        }
        return Some(Cid::encrypted(decoded.hash, key));
    }
    let (host, path) = url.strip_prefix("https://")?.split_once('/')?;
    if !matches!(host, "cdn.iris.to" | "upload.iris.to" | "cdn.zapstore.dev") {
        return None;
    }
    let (name, suffix) = path
        .split_once('.')
        .map_or((path, None), |(n, s)| (n, Some(s)));
    if !matches!(suffix, None | Some("webp" | "png" | "jpg" | "jpeg"))
        || name.len() != 64
        || name.bytes().any(|c| c.is_ascii_uppercase())
    {
        return None;
    }
    let mut bytes = [0; 32];
    hex::decode_to_slice(name, &mut bytes).ok()?;
    Some(Cid {
        hash: bytes,
        key: None,
    })
}

// Reader verifies the digest before handing us the object, including cached and peer reads.
fn cover_thumbnail(cid: &Cid, data: &[u8], size: (u32, u32)) -> Option<String> {
    match cid.key {
        Some(key) => thumbnail(&decrypt_object(data, &key).ok()?, size),
        None => thumbnail(data, size),
    }
}

fn thumbnail(data: &[u8], size: (u32, u32)) -> Option<String> {
    let mut decoder = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(32 * 1024 * 1024);
    decoder.limits(limits);
    let image = decoder.decode().ok()?.thumbnail(size.0, size.1);
    let mut png = Cursor::new(Vec::new());
    image.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(STANDARD.encode(png.into_inner()))
}

pub(crate) const MAX_IMAGES: usize = 16;

// Only the active detail view requests previews. Revalidate at the platform boundary
// and use the same verified block store and peer settings as catalog reads.
pub fn gallery(library: &std::path::Path, urls: &[String]) -> Result<Vec<Option<String>>> {
    anyhow::ensure!(urls.len() <= MAX_IMAGES, "Too many screenshots");
    let art: Vec<_> = urls.iter().map(|s| artwork_cid(s)).collect();
    if art.iter().all(Option::is_none) {
        return Ok(vec![]);
    }
    let root = library
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Missing data folder"))?;
    let prefs = crate::settings::Preferences::load(root)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let reader = Reader::open(&root.join("Discovery"), !prefs.disable_peers).await?;
            let results = load_with_progress(&reader, (960, 600), art, &[], None).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), reader.close()).await;
            Ok(results)
        })
}

#[cfg(any(target_os = "macos", target_os = "android"))]
pub(crate) fn gallery_request(library: &std::path::Path, input: &str) -> Result<serde_json::Value> {
    let urls: Vec<String> = serde_json::from_str(input)?;
    Ok(serde_json::json!({"screenshots": gallery(library, &urls)?}))
}

const MAX_COVERS: usize = 40;

// Prioritize the web carousel's picks first, then load remaining store thumbnails up to the catalog cap.
// Return every result at its original index so the full store keeps its Hot order.
fn cover_order(count: usize, featured: &[usize]) -> impl Iterator<Item = usize> + '_ {
    featured
        .iter()
        .copied()
        .filter(move |&i| i < count)
        .chain((0..count).filter(|i| !featured.contains(i)))
        .take(MAX_COVERS)
}

pub(crate) async fn load_with_progress(
    reader: &Reader,
    size: (u32, u32),
    covers: Vec<Option<Cid>>,
    featured: &[usize],
    control: Option<&crate::app::LoadControl>,
) -> Vec<Option<String>> {
    let mut results = vec![None; covers.len()];
    let ordered: Vec<(usize, Option<Cid>)> = cover_order(covers.len(), featured)
        .map(|i| (i, covers[i].clone()))
        .collect();
    let total = ordered.iter().filter(|(_, cid)| cid.is_some()).count();
    let mut done = 0usize;
    let mut requests = stream::iter(ordered)
        .map(|(i, cid)| async move {
            let cid = cid?;
            let limit = 2 * 1024 * 1024 + if cid.key.is_some() { 16 } else { 0 };
            let data = reader
                .get(cid.hash, limit)
                .await
                .ok()
                .and_then(|bytes| cover_thumbnail(&cid, &bytes, size));
            Some((i, data))
        })
        .buffer_unordered(8);
    let _ = tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(row) = requests.next().await {
            if control.is_some_and(crate::app::LoadControl::is_cancelled) {
                break;
            }
            if let Some((i, data)) = row {
                if let Some(data) = data {
                    results[i] = Some(data);
                }
                done += 1;
                if let Some(c) = control
                    && total > 0
                {
                    let frac = 0.30 + 0.60 * (done.min(total) as f32 / total as f32);
                    c.set_fraction(
                        "Loading artwork…",
                        format!("{}/{total} covers", done.min(total)),
                        frac,
                    );
                }
            }
        }
    })
    .await;
    results
}

#[test]
fn featured_covers_load_first_and_cover_the_full_store_budget_without_duplicates() {
    let ordered: Vec<usize> = cover_order(20, &[0, 2, 15]).collect();
    assert_eq!(ordered.len(), 20);
    assert_eq!(&ordered[..5], &[0, 2, 15, 1, 3]);
    assert_eq!(cover_order(2, &[]).collect::<Vec<_>>(), [0, 1]);
    assert_eq!(cover_order(50, &[0, 49]).count(), MAX_COVERS);
}

#[test]
fn accepts_only_pinned_art_and_rejects_malformed_images() {
    let hash = "ae".repeat(32);
    let link = format!("https://cdn.iris.to/{hash}.png");
    assert_eq!(artwork_cid(&link).map(|cid| cid.hash), Some([0xae; 32]));
    for bad in [
        format!("{link}?redirect=elsewhere"),
        link.replace("cdn.iris.to", "example.org"),
        link.replace(".png", ".svg"),
        link.replace(&hash, "../image"),
    ] {
        assert_eq!(artwork_cid(&bad), None)
    }
    assert!(thumbnail(b"invalid", (512, 320)).is_none());
}

#[test]
fn accepts_the_haps_artwork_vector_and_authenticates_before_decoding() {
    let url = "htree://nhash1qqsyf9e9lzwa60evkuewc8rxygfcquv7uq2ye4ezdg8mpaq7wxff24q9yyq4u0fc9k6dmq74n2jhgfun444hjq6qn6r9eqauh32gx5zf7ppmc9gufux7q";
    let size = (512, 320);
    let cid = artwork_cid(url).unwrap();
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=").unwrap();
    let (mut bytes, key) =
        hashtree_core::encrypt_object(&png, hashtree_core::EncryptionMode::ChkV1).unwrap();
    assert_eq!(cid.hash, hashtree_core::sha256(&bytes));
    assert_eq!(cid.key, Some(key));
    assert!(cover_thumbnail(&cid, &bytes, size).is_some());
    bytes[0] ^= 1;
    assert!(cover_thumbnail(&cid, &bytes, size).is_none());
    for extra in ["/cover", "?host=example.com", "#x", " "] {
        assert!(artwork_cid(&format!("{url}{extra}")).is_none());
    }
}

#[test]
fn gallery_uses_web_pins_and_preserves_partial_cached_results() -> Result<()> {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/parity-vectors.json"))?;
    for item in vectors["listingImages"].as_array().unwrap() {
        let url = item["url"].as_str().unwrap();
        assert_eq!(artwork_cid(url).is_some(), item["valid"], "{url}");
    }
    let dir = tempfile::tempdir()?;
    std::fs::write(
        dir.path().join("settings.json"),
        r#"{"disable_peers":true}"#,
    )?;
    let mut urls = Vec::new();
    for data in [
        include_bytes!("../../public/icon-192.png").as_slice(),
        b"broken",
        include_bytes!("../../public/icon-512.png").as_slice(),
    ] {
        let hash = hashtree_core::sha256(data);
        crate::store::write_cached_block_to(&dir.path().join("Blocks"), hash, data);
        urls.push(format!("https://cdn.iris.to/{}.png", hex::encode(hash)));
    }
    let library = dir.path().join("Library");
    let shots = gallery(&library, &urls)?;
    assert_eq!(shots.len(), 3);
    assert!(shots[0].is_some() && shots[1].is_none() && shots[2].is_some());
    assert_ne!(shots[0], shots[2]);
    assert!(gallery(&library, &vec![urls[0].clone(); MAX_IMAGES + 1]).is_err());
    Ok(())
}
