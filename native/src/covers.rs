//! Artwork supplied by a listing can identify a block, never a network endpoint.
//! Decode and downsize before handing any picture to the platform image view.
use crate::store::Reader;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use image::{ImageFormat, ImageReader};
use std::io::Cursor;
use std::time::Duration;

pub(crate) fn digest(url: &str) -> Option<[u8; 32]> {
    let path = url.strip_prefix("https://cdn.iris.to/")?;
    let (name, suffix) = path.split_once('.')?;
    if !matches!(suffix, "webp" | "png")
        || name.len() != 64
        || name.bytes().any(|c| c.is_ascii_uppercase())
    {
        return None;
    }
    let mut bytes = [0; 32];
    hex::decode_to_slice(name, &mut bytes).ok()?;
    Some(bytes)
}

fn thumbnail(data: &[u8]) -> Option<String> {
    let mut decoder = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(32 * 1024 * 1024);
    decoder.limits(limits);
    let image = decoder.decode().ok()?.thumbnail(512, 320);
    let mut png = Cursor::new(Vec::new());
    image.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(STANDARD.encode(png.into_inner()))
}

pub(crate) async fn load(reader: &Reader, hashes: Vec<Option<[u8; 32]>>) -> Vec<Option<String>> {
    let mut results = vec![None; hashes.len()];
    let mut requests = stream::iter(hashes.into_iter().take(10).enumerate())
        .map(|(i, hash)| async move {
            let data = reader.get(hash?, 2 * 1024 * 1024).await.ok()?;
            Some((i, thumbnail(&data)?))
        })
        .buffer_unordered(6);
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(row) = requests.next().await {
            if let Some((i, data)) = row {
                results[i] = Some(data);
            }
        }
    })
    .await;
    results
}

#[test]
fn accepts_only_pinned_art_and_rejects_malformed_images() {
    let hash = "ae".repeat(32);
    let link = format!("https://cdn.iris.to/{hash}.png");
    assert_eq!(digest(&link), Some([0xae; 32]));
    for bad in [
        format!("{link}?redirect=elsewhere"),
        link.replace("cdn.iris.to", "example.org"),
        link.replace(".png", ".svg"),
        link.replace(&hash, "../image"),
    ] {
        assert_eq!(digest(&bad), None)
    }
    assert!(thumbnail(b"invalid").is_none());
}
