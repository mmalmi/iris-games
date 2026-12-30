//! Lossless Nostr kind-0 profile editing routed through the local Hashtree store.
//! Picture uploads never talk to Blossom servers directly: they go through
//! `crate::store::blobs::put_encrypted_file`, which CHK-encrypts into `htree://<nhash>/<filename>`
//! (so servers like `upload.iris.to` accept the blocks and Iris Chat reads them directly),
//! persists verified blocks locally for P2P seeding, and lets Hashtree decide which Blossom
//! servers (if any) to mirror to.
use crate::{
    net::{
        announce::{publish_event_to_relays, query_social_lists},
        roster::{Avatar, avatar_http_client, download_avatar, proxy_url},
    },
    store::blobs::{
        MAX_PUBLIC_BLOB_BYTES, load_shrunk_avatar_png, put_encrypted_file,
        read_htree_picture_bytes, sanitize_htree_picture_url, save_shrunk_avatar_png,
    },
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{Event, EventBuilder, Keys, Kind, Tag, Timestamp};
use serde_json::{Map, Value};
use std::{cmp::Reverse, path::Path, sync::Arc};

pub const MAX_AVATAR_UPLOAD_BYTES: usize = MAX_PUBLIC_BLOB_BYTES;
pub const MAX_PROFILE_NAME_LENGTH: usize = 64;

#[derive(Clone)]
pub struct SavedProfile {
    pub event: Event,
    pub name: String,
    pub picture: String,
    pub published: bool,
    pub avatar: Option<Arc<Avatar>>,
}

fn is_bidi_or_control(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

pub fn clean_editable_name(raw: &str) -> String {
    raw.chars()
        .filter(|&c| !is_bidi_or_control(c))
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_PROFILE_NAME_LENGTH)
        .collect()
}

/// Sanitize a profile picture reference: public `https://` URL or `htree://` / `nhash://` picture.
pub fn sanitize_picture_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return None;
    }
    if let Some(htree) = sanitize_htree_picture_url(trimmed) {
        return Some(htree);
    }
    let url = url::Url::parse(trimmed).ok()?;
    let domain = url.domain()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || !domain.contains('.')
        || domain.ends_with(".localhost")
    {
        return None;
    }
    Some(url.to_string())
}

pub fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis" || &bytes[8..12] == b"mif1")
    {
        Some("image/avif")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

fn contains_secret_key(content: &str, tags: &[Tag]) -> bool {
    if content.to_ascii_lowercase().contains("nsec1") {
        return true;
    }
    tags.iter().any(|t| {
        t.as_slice()
            .iter()
            .any(|s| s.to_ascii_lowercase().contains("nsec1"))
    })
}

/// Build a signed lossless kind-0 profile event updating only `name` and/or `picture`
/// while preserving all untouched JSON fields and event tags.
pub fn build_profile_event(
    keys: &Keys,
    base: Option<&Event>,
    name: Option<&str>,
    picture: Option<&str>,
    now_sec: u64,
) -> Result<Event> {
    let mut obj: Map<String, Value> = match base {
        Some(ev) => match serde_json::from_str::<Value>(&ev.content)
            .context("Profile metadata contains unreadable JSON.")?
        {
            Value::Object(map) => map,
            _ => bail!("Profile metadata must be a JSON object."),
        },
        None => Map::new(),
    };

    let previous_picture = obj
        .get("picture")
        .and_then(Value::as_str)
        .map(str::to_owned);

    if let Some(raw_name) = name {
        let next_name = clean_editable_name(raw_name);
        let prev_name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let prev_display = obj
            .get("display_name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let has_name = !prev_name.trim().is_empty();
        let has_display = !prev_display.trim().is_empty();

        if has_name && has_display && prev_name != prev_display {
            if next_name.is_empty() {
                obj.remove("display_name");
            } else {
                obj.insert("display_name".into(), Value::String(next_name));
            }
        } else if has_name && !has_display {
            if next_name.is_empty() {
                obj.remove("name");
            } else {
                obj.insert("name".into(), Value::String(next_name));
            }
        } else if !has_name && has_display {
            if next_name.is_empty() {
                obj.remove("display_name");
            } else {
                obj.insert("display_name".into(), Value::String(next_name));
            }
        } else if next_name.is_empty() {
            obj.remove("name");
            obj.remove("display_name");
        } else {
            obj.insert("name".into(), Value::String(next_name.clone()));
            obj.insert("display_name".into(), Value::String(next_name));
        }
    }

    if let Some(raw_picture) = picture {
        let trimmed = raw_picture.trim();
        if trimmed.is_empty() {
            obj.remove("picture");
        } else {
            let safe =
                sanitize_picture_url(trimmed).context("Enter a valid https:// picture URL.")?;
            obj.insert("picture".into(), Value::String(safe));
        }
    }

    let current_picture = obj.get("picture").and_then(Value::as_str);
    let current_banner = obj.get("banner").and_then(Value::as_str);
    let removed_picture = previous_picture
        .as_deref()
        .filter(|prev| Some(*prev) != current_picture && Some(*prev) != current_banner);

    let tags: Vec<Tag> = base
        .map(|ev| {
            ev.tags
                .iter()
                .filter(|tag| {
                    let Some(removed) = removed_picture else {
                        return true;
                    };
                    let slice = tag.as_slice();
                    if slice.first().map(String::as_str) != Some("imeta") {
                        return true;
                    }
                    !slice
                        .iter()
                        .any(|part| part.strip_prefix("url ") == Some(removed))
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let content = serde_json::to_string(&Value::Object(obj))?;
    ensure!(
        !contains_secret_key(&content, &tags),
        "Remove the secret key before saving."
    );
    ensure!(content.len() <= 65_536, "Profile metadata is too large.");

    let created_at = now_sec.max(base.map_or(0, |ev| ev.created_at.as_secs().saturating_add(1)));
    EventBuilder::new(Kind::Metadata, content)
        .tags(tags)
        .custom_created_at(Timestamp::from(created_at))
        .sign_with_keys(keys)
        .context("Could not sign profile update.")
}

fn latest_profile_event(events: Vec<Event>, author: nostr::PublicKey) -> Option<Event> {
    let max_ts = Timestamp::now().as_secs().saturating_add(300);
    events
        .into_iter()
        .filter(|e| {
            e.kind == Kind::Metadata
                && e.pubkey == author
                && e.content.len() <= 65_536
                && e.tags.len() <= 4096
                && e.created_at.as_secs() <= max_ts
        })
        .max_by_key(|e| (e.created_at, Reverse(e.id)))
}

/// Save an optional image through the local Hashtree store (which persists it for P2P
/// seeding and decides which Blossom servers, if any, to mirror to), merge lossless
/// kind-0 edits against the latest known profile event, sign and publish to relays.
pub async fn save_profile(
    app_root: Option<&Path>,
    keys: &Keys,
    name: Option<String>,
    mut picture: Option<String>,
    image_file: Option<(Vec<u8>, String)>,
) -> Result<SavedProfile> {
    let mut local_avatar = None;
    if let Some((bytes, file_name)) = image_file {
        let mime = detect_image_mime(&bytes)
            .context("Select a PNG, JPEG, WebP, GIF, AVIF, or BMP image.")?;
        local_avatar = Avatar::from_image_bytes(&bytes).map(Arc::new);
        let written = put_encrypted_file(app_root, keys, &bytes, &file_name, mime, None).await?;
        if let Some(root) = app_root
            && let Some(av) = local_avatar.as_ref()
            && let Some(png) = av.png_bytes()
        {
            save_shrunk_avatar_png(root, &written.url, &png);
        }
        picture = Some(written.url);
    }

    let existing_events = query_social_lists(&[keys.public_key()], &[0]).await;
    let base = latest_profile_event(existing_events, keys.public_key());
    let now_sec = Timestamp::now().as_secs();
    let event = build_profile_event(
        keys,
        base.as_ref(),
        name.as_deref(),
        picture.as_deref(),
        now_sec,
    )?;
    let published = publish_event_to_relays(&event).await;

    let parsed: Value = serde_json::from_str(&event.content).unwrap_or(Value::Null);
    let final_name =
        crate::names::display(&parsed).unwrap_or_else(|| crate::names::fallback(keys.public_key()));
    let final_picture = parsed["picture"]
        .as_str()
        .and_then(sanitize_picture_url)
        .unwrap_or_default();

    // Prefer shrunk avatar LRU / local Hashtree store for `htree://` pictures before HTTPS imgproxy.
    if local_avatar.is_none() && final_picture.starts_with("htree://") {
        if let Some(root) = app_root
            && let Some(png) = load_shrunk_avatar_png(root, &final_picture)
        {
            local_avatar = Avatar::from_shrunk_png_bytes(&png).map(Arc::new);
        }
        if local_avatar.is_none()
            && let Some(bytes) = read_htree_picture_bytes(
                app_root,
                &final_picture,
                Some(keys.public_key()),
                MAX_AVATAR_UPLOAD_BYTES,
            )
            .await
            && let Some(av) = Avatar::from_image_bytes(&bytes)
        {
            if let Some(root) = app_root
                && let Some(png) = av.png_bytes()
            {
                save_shrunk_avatar_png(root, &final_picture, &png);
            }
            local_avatar = Some(Arc::new(av));
        }
    }
    if local_avatar.is_none()
        && !final_picture.is_empty()
        && let Some(proxied) = proxy_url(&final_picture)
        && let Some(client) = avatar_http_client()
    {
        local_avatar = download_avatar(&client, &proxied).await.map(Arc::new);
    }

    Ok(SavedProfile {
        event,
        name: final_name,
        picture: final_picture,
        published,
        avatar: local_avatar,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::blobs::{
        load_public_blobs, load_shrunk_avatar_png, put_encrypted_file, read_htree_picture_bytes,
        save_shrunk_avatar_png,
    };
    use sha2::Digest;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn lossless_profile_merge_preserves_unknown_fields_and_distinct_handle() -> Result<()> {
        let keys = Keys::generate();
        let base = EventBuilder::new(
            Kind::Metadata,
            serde_json::json!({
                "name": "alice_handle",
                "display_name": "Old Alice",
                "about": "Builder",
                "lud16": "alice@example.com",
                "picture": "https://cdn.iris.to/old.png",
                "custom_obj": {"nested": 42}
            })
            .to_string(),
        )
        .tags([
            Tag::parse(["imeta", "url https://cdn.iris.to/old.png", "m image/png"])?,
            Tag::parse(["r", "https://example.com"])?,
        ])
        .custom_created_at(Timestamp::from(1000))
        .sign_with_keys(&keys)?;

        let updated = build_profile_event(
            &keys,
            Some(&base),
            Some("New Alice"),
            Some("https://cdn.iris.to/new.png"),
            1000,
        )?;
        assert_eq!(updated.created_at.as_secs(), 1001);
        let parsed: Value = serde_json::from_str(&updated.content)?;
        assert_eq!(parsed["name"], "alice_handle");
        assert_eq!(parsed["display_name"], "New Alice");
        assert_eq!(parsed["about"], "Builder");
        assert_eq!(parsed["lud16"], "alice@example.com");
        assert_eq!(parsed["custom_obj"]["nested"], 42);
        assert_eq!(parsed["picture"], "https://cdn.iris.to/new.png");
        assert_eq!(updated.tags.len(), 1);
        assert_eq!(
            updated.tags.first().unwrap().as_slice(),
            ["r", "https://example.com"]
        );
        Ok(())
    }

    #[test]
    fn rejects_secret_keys_and_unsafe_picture_urls_while_allowing_htree_pictures() {
        let keys = Keys::generate();
        assert!(build_profile_event(&keys, None, Some("hi nsec1secret"), None, 10).is_err());
        assert!(
            build_profile_event(
                &keys,
                None,
                Some("Alice"),
                Some("http://example.com/a.png"),
                10
            )
            .is_err()
        );
        assert!(
            build_profile_event(
                &keys,
                None,
                Some("Alice"),
                Some("https://127.0.0.1/a.png"),
                10
            )
            .is_err()
        );
        assert!(
            build_profile_event(&keys, None, Some("Alice"), Some("javascript:alert(1)"), 10)
                .is_err()
        );
        assert!(
            build_profile_event(&keys, None, Some("Alice"), Some("htree://not-an-nhash"), 10)
                .is_err()
        );
        let plain_nhash = hashtree_core::nhash_encode(&[0x42u8; 32]).unwrap();
        assert!(
            build_profile_event(
                &keys,
                None,
                Some("Alice"),
                Some(&format!("htree://{plain_nhash}/evil.svg")),
                10
            )
            .is_err()
        );
        let chk_nhash = hashtree_core::nhash_encode_full(&hashtree_core::NHashData {
            hash: [0x42u8; 32],
            decrypt_key: Some(hashtree_core::ObjectKey::from_bytes(&[0x11u8; 32]).unwrap()),
        })
        .unwrap();
        let htree_url = format!("htree://{chk_nhash}/avatar.png");
        assert_eq!(
            sanitize_picture_url(&htree_url).as_deref(),
            Some(htree_url.as_str())
        );
        assert_eq!(
            sanitize_picture_url(&format!("nhash://{chk_nhash}/avatar.png")).as_deref(),
            Some(htree_url.as_str())
        );
        assert_eq!(
            sanitize_picture_url("https://cdn.iris.to/pic.png").as_deref(),
            Some("https://cdn.iris.to/pic.png")
        );
    }

    #[tokio::test]
    async fn hashtree_put_encrypted_file_stores_locally_mirrors_ciphertext_and_decrypts()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let keys = Keys::generate();
        let png = {
            let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([0x20, 0x80, 0xff, 0xff]));
            let mut out = std::io::Cursor::new(Vec::new());
            img.write_to(&mut out, image::ImageFormat::Png)?;
            out.into_inner()
        };

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let png_for_srv = png.clone();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 16384];
            let n = socket.read(&mut buf).await.unwrap();
            let raw = &buf[..n];
            let sep = raw
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .expect("HTTP header separator");
            let head = String::from_utf8_lossy(&raw[..sep]);
            let body_bytes = &raw[sep + 4..];
            assert!(head.starts_with("PUT /upload HTTP/1.1"), "{head}");
            assert!(
                head.to_ascii_lowercase()
                    .contains("content-type: application/octet-stream"),
                "{head}"
            );
            assert!(
                head.contains("authorization: Nostr ") || head.contains("Authorization: Nostr ")
            );
            // Must upload CHK-encrypted ciphertext (never raw plaintext PNG bytes) so upload.iris.to accepts it.
            assert_ne!(body_bytes, png_for_srv.as_slice());
            assert!(!body_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
            let cipher_hex = hex::encode(sha2::Sha256::digest(body_bytes));
            assert!(
                head.to_ascii_lowercase()
                    .contains(&format!("x-sha-256: {cipher_hex}")),
                "{head}"
            );
            let resp_body = serde_json::json!({
                "url": format!("https://upload.iris.to/{cipher_hex}"),
                "sha256": cipher_hex,
                "type": "application/octet-stream"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let written = put_encrypted_file(
            Some(dir.path()),
            &keys,
            &png,
            "face.png",
            "image/png",
            Some(&[format!("http://{addr}")]),
        )
        .await?;
        server.await?;
        assert!(written.stored_local);
        assert!(written.cid.key.is_some());
        assert_eq!(written.url, format!("htree://{}/face.png", written.nhash));
        assert!(load_public_blobs(dir.path()).contains(&written.hash));

        // Decrypting from local Hashtree recovers the exact original PNG bytes.
        let decrypted =
            read_htree_picture_bytes(Some(dir.path()), &written.url, None, 1024 * 1024).await;
        assert_eq!(decrypted.as_deref(), Some(png.as_slice()));

        // Shrunk avatar disk LRU round-trips cleanly.
        let avatar = Avatar::from_image_bytes(&png).expect("decode avatar");
        let shrunk_png = avatar.png_bytes().expect("shrunk png");
        save_shrunk_avatar_png(dir.path(), &written.url, &shrunk_png);
        assert_eq!(
            load_shrunk_avatar_png(dir.path(), &written.url).as_deref(),
            Some(shrunk_png.as_slice())
        );

        // Blossom-free mode (0 write servers): persists locally + P2P index without HTTP.
        let local_dir = tempfile::tempdir()?;
        let local_only = put_encrypted_file(
            Some(local_dir.path()),
            &keys,
            &png,
            "face.png",
            "image/png",
            Some(&[]),
        )
        .await?;
        assert!(local_only.stored_local);
        assert!(local_only.servers.is_empty());
        assert_eq!(
            local_only.url,
            format!("htree://{}/face.png", local_only.nhash)
        );
        assert!(load_public_blobs(local_dir.path()).contains(&local_only.hash));
        assert_eq!(
            read_htree_picture_bytes(Some(local_dir.path()), &local_only.url, None, 1024 * 1024)
                .await
                .as_deref(),
            Some(png.as_slice())
        );
        Ok(())
    }
}
