//! Lossless Nostr kind-0 profile editing and BUD-02 Blossom picture upload.
//! Matches `src/profile-editor.ts` semantics without adding new dependencies.
use crate::{
    net::{
        announce::{publish_event_to_relays, query_social_lists},
        roster::{Avatar, avatar_http_client, download_avatar, proxy_url},
    },
    store::select_latest_blossom_servers,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use nostr::{Event, EventBuilder, Keys, Kind, Tag, Timestamp};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{cmp::Reverse, sync::Arc, time::Duration};

pub const BLOSSOM_UPLOAD_URL: &str = "https://upload.iris.to";
pub const BLOSSOM_READ_HOST: &str = "cdn.iris.to";
pub const BLOSSOM_AUTH_KIND: u16 = 24242;
pub const BLOSSOM_AUTH_EXPIRATION_SECONDS: u64 = 300;
pub const MAX_AVATAR_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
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

pub fn sanitize_picture_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return None;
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
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        Some("image/avif")
    } else {
        None
    }
}

fn extension_for_mime(mime: &str, file_name: &str) -> &'static str {
    match mime {
        "image/jpeg" => ".jpg",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        "image/avif" => ".avif",
        "image/png" => ".png",
        _ => {
            let lower = file_name.to_ascii_lowercase();
            if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                ".jpg"
            } else if lower.ends_with(".webp") {
                ".webp"
            } else if lower.ends_with(".gif") {
                ".gif"
            } else if lower.ends_with(".avif") {
                ".avif"
            } else {
                ".png"
            }
        }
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

fn normalize_uploaded_picture_url(
    raw_url: Option<&str>,
    hash_hex: &str,
    mime: &str,
    file_name: &str,
) -> Result<String> {
    if let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) {
        let safe = sanitize_picture_url(raw).context("Upload server returned an invalid URL.")?;
        let mut parsed = url::Url::parse(&safe)?;
        if matches!(
            parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
            Some("blossom.iris.to" | "upload.iris.to")
        ) {
            let _ = parsed.set_host(Some(BLOSSOM_READ_HOST));
        }
        return Ok(parsed.to_string());
    }
    Ok(format!(
        "https://{BLOSSOM_READ_HOST}/{hash_hex}{}",
        extension_for_mime(mime, file_name)
    ))
}

fn build_blossom_auth_event(
    keys: &Keys,
    file_name: &str,
    hash_hex: &str,
    now_sec: u64,
) -> Result<Event> {
    let safe_name = file_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("avatar.png");
    let expiration = now_sec.saturating_add(BLOSSOM_AUTH_EXPIRATION_SECONDS);
    let tags = vec![
        Tag::parse(["t", "upload"])?,
        Tag::parse(["x", hash_hex])?,
        Tag::parse(["expiration", &expiration.to_string()])?,
    ];
    EventBuilder::new(Kind::from(BLOSSOM_AUTH_KIND), format!("Upload {safe_name}"))
        .tags(tags)
        .custom_created_at(Timestamp::from(now_sec))
        .sign_with_keys(keys)
        .context("Could not authorize picture upload.")
}

fn parse_blossom_response(
    status: u16,
    body_text: &str,
    reason_header: Option<&str>,
    hash_hex: &str,
    mime: &str,
    file_name: &str,
) -> Result<String> {
    if !(200..300).contains(&status) {
        if let Some(reason) = reason_header.map(str::trim).filter(|s| !s.is_empty()) {
            bail!("{reason}");
        }
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text) {
            for key in ["error", "message"] {
                if let Some(msg) = map.get(key).and_then(Value::as_str).map(str::trim)
                    && !msg.is_empty()
                {
                    bail!("{msg}");
                }
            }
        }
        let plain = body_text.trim();
        if !plain.is_empty() && plain.len() <= 160 {
            bail!("{plain}");
        }
        bail!("Upload failed (HTTP {status}).");
    }

    let mut raw_url: Option<String> = None;
    let mut final_mime = mime.to_owned();
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text) {
        if let Some(sha) = map.get("sha256").and_then(Value::as_str)
            && !sha.eq_ignore_ascii_case(hash_hex)
        {
            bail!("Uploaded file checksum did not match.");
        }
        if let Some(url) = map.get("url").and_then(Value::as_str) {
            raw_url = Some(url.to_owned());
        }
        if let Some(t) = map.get("type").and_then(Value::as_str).map(str::trim)
            && !t.is_empty()
        {
            final_mime = t.to_owned();
        }
    }
    normalize_uploaded_picture_url(raw_url.as_deref(), hash_hex, &final_mime, file_name)
}

/// Upload an image to the user's BUD-03 Blossom server(s) (or `upload.iris.to` fallback).
pub async fn upload_profile_picture(
    keys: &Keys,
    bytes: &[u8],
    file_name: &str,
    servers_override: Option<&[String]>,
) -> Result<String> {
    ensure!(!bytes.is_empty(), "Selected image file is empty.");
    ensure!(
        bytes.len() <= MAX_AVATAR_UPLOAD_BYTES,
        "Image must be 10 MB or smaller."
    );
    let mime = detect_image_mime(bytes).context("Select a PNG, JPEG, WebP, GIF, or AVIF image.")?;
    let hash_hex = hex::encode(Sha256::digest(bytes));
    let now_sec = Timestamp::now().as_secs();
    let auth_event = build_blossom_auth_event(keys, file_name, &hash_hex, now_sec)?;
    let auth_json = serde_json::to_string(&auth_event)?;
    let auth_header = format!("Nostr {}", STANDARD.encode(auth_json.as_bytes()));

    let servers: Vec<String> = if let Some(list) = servers_override {
        list.iter()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        let bud03 = query_social_lists(&[keys.public_key()], &[10063]).await;
        let mut list = select_latest_blossom_servers(&bud03, keys.public_key());
        if !list
            .iter()
            .any(|s| s.eq_ignore_ascii_case(BLOSSOM_UPLOAD_URL))
        {
            list.push(BLOSSOM_UPLOAD_URL.to_owned());
        }
        list
    };
    ensure!(!servers.is_empty(), "No picture upload server available.");

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .context("Could not start picture upload.")?;

    let mut last_err = anyhow::anyhow!("Couldn’t upload picture.");
    for server in servers {
        let upload_url = format!("{}/upload", server.trim_end_matches('/'));
        let resp = match client
            .put(&upload_url)
            .header("Accept", "application/json")
            .header("Authorization", &auth_header)
            .header("Content-Type", mime)
            .header("X-SHA-256", &hash_hex)
            .body(bytes.to_vec())
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                last_err = anyhow::anyhow!("Network error uploading picture: {err}");
                continue;
            }
        };
        let status = resp.status().as_u16();
        let reason = resp
            .headers()
            .get("x-reason")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let body = resp.text().await.unwrap_or_default();
        match parse_blossom_response(status, &body, reason.as_deref(), &hash_hex, mime, file_name) {
            Ok(url) => return Ok(url),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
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

/// Upload an optional image file, merge lossless kind-0 edits against the latest known
/// profile event, sign and publish to relays, and return the resulting profile snapshot.
pub async fn save_profile(
    keys: &Keys,
    name: Option<String>,
    mut picture: Option<String>,
    image_file: Option<(Vec<u8>, String)>,
) -> Result<SavedProfile> {
    let mut local_avatar = None;
    if let Some((bytes, file_name)) = image_file {
        local_avatar = Avatar::from_image_bytes(&bytes).map(Arc::new);
        let uploaded_url = upload_profile_picture(keys, &bytes, &file_name, None).await?;
        picture = Some(uploaded_url);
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
    fn rejects_secret_keys_and_unsafe_picture_urls() {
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
        assert_eq!(
            sanitize_picture_url("https://cdn.iris.to/pic.png").as_deref(),
            Some("https://cdn.iris.to/pic.png")
        );
    }

    #[tokio::test]
    async fn blossom_upload_signs_bud02_auth_and_normalizes_cdn_host() -> Result<()> {
        let keys = Keys::generate();
        let png = {
            let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([0x20, 0x80, 0xff, 0xff]));
            let mut out = std::io::Cursor::new(Vec::new());
            img.write_to(&mut out, image::ImageFormat::Png)?;
            out.into_inner()
        };
        let expected_hash = hex::encode(Sha256::digest(&png));

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let expected_hash_srv = expected_hash.clone();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = socket.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("PUT /upload HTTP/1.1"), "{req}");
            assert!(
                req.to_ascii_lowercase()
                    .contains(&format!("x-sha-256: {expected_hash_srv}")),
                "{req}"
            );
            assert!(req.contains("authorization: Nostr ") || req.contains("Authorization: Nostr "));
            let body = serde_json::json!({
                "url": format!("https://upload.iris.to/{expected_hash_srv}.png"),
                "sha256": expected_hash_srv,
                "type": "image/png"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let url =
            upload_profile_picture(&keys, &png, "face.png", Some(&[format!("http://{addr}")]))
                .await?;
        server.await?;
        assert_eq!(url, format!("https://cdn.iris.to/{expected_hash}.png"));
        Ok(())
    }
}
