//! Artwork supplied by a listing can identify a block, never a network endpoint.
//! Decode and downsize before handing any picture to the platform image view.
use crate::store::Reader;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use hashtree_core::{Cid, EncryptionMode, decrypt_object, nhash_decode, nhash_encode_full};
use image::{ImageFormat, ImageReader};
use std::io::Cursor;
use std::time::Duration;

pub(crate) fn artwork_cid(url: &str) -> Option<Cid> {
    if let Some(value) = url.strip_prefix("htree://") {
        if value.len() > 132 || !value.starts_with("nhash1") {
            return None;
        }
        let decoded = nhash_decode(value).ok()?;
        let key = decoded.decrypt_key?;
        if key.mode() == EncryptionMode::RndV1 || nhash_encode_full(&decoded).ok()? != value {
            return None;
        }
        return Some(Cid::encrypted(decoded.hash, key));
    }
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
    Some(Cid {
        hash: bytes,
        key: None,
    })
}

// Reader verifies the digest before handing us the object, including cached and peer reads.
fn cover_thumbnail(cid: &Cid, data: &[u8]) -> Option<String> {
    match cid.key {
        Some(key) => thumbnail(&decrypt_object(data, &key).ok()?),
        None => thumbnail(data),
    }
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

pub(crate) async fn load(
    reader: &Reader,
    covers: Vec<Option<Cid>>,
    featured: &[usize],
) -> Vec<Option<String>> {
    let mut results = vec![None; covers.len()];
    let mut requests =
        stream::iter(cover_order(covers.len(), featured).map(|i| (i, covers[i].clone())))
            .map(|(i, cid)| async move {
                let cid = cid?;
                let limit = 2 * 1024 * 1024 + if cid.key.is_some() { 16 } else { 0 };
                let data = reader.get(cid.hash, limit).await.ok()?;
                Some((i, cover_thumbnail(&cid, &data)?))
            })
            .buffer_unordered(8);
    let _ = tokio::time::timeout(Duration::from_secs(6), async {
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
    assert!(thumbnail(b"invalid").is_none());
}

#[test]
fn accepts_the_haps_artwork_vector_and_authenticates_before_decoding() {
    let url = "htree://nhash1qqsyf9e9lzwa60evkuewc8rxygfcquv7uq2ye4ezdg8mpaq7wxff24q9yyq4u0fc9k6dmq74n2jhgfun444hjq6qn6r9eqauh32gx5zf7ppmc9gufux7q";
    let cid = artwork_cid(url).unwrap();
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=").unwrap();
    let (mut bytes, key) = hashtree_core::encrypt_object(&png, EncryptionMode::ChkV1).unwrap();
    assert_eq!(cid.hash, hashtree_core::sha256(&bytes));
    assert_eq!(cid.key, Some(key));
    assert!(cover_thumbnail(&cid, &bytes).is_some());
    bytes[0] ^= 1;
    assert!(cover_thumbnail(&cid, &bytes).is_none());
    for extra in ["/cover", "?host=example.com", "#x", " "] {
        assert!(artwork_cid(&format!("{url}{extra}")).is_none());
    }
}
