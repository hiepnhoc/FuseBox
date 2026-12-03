//! What muse.ai makes, as HiBox serves it: files kept for a week and served at
//! `/v1/media/{name}` (muse2api's path), and the image and video jobs.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::http::HeaderMap;
use base64::Engine;
use serde_json::{Value, json};

use super::account;
use super::tunnel::{Refused, Tunnel};
use super::turn;
use crate::accounts::Account;
use crate::media::{Outcome, fail};
use crate::state::App;

const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
const IMAGE_DEADLINE: Duration = Duration::from_secs(5 * 60);
const VIDEO_DEADLINE: Duration = Duration::from_secs(20 * 60);

pub fn dir(auth_dir: &Path) -> PathBuf {
    auth_dir.join("muse-media")
}

fn ext(mime: &str) -> &'static str {
    match mime.split(';').next().unwrap_or("").trim() {
        "image/webp" => "webp",
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        _ => "bin",
    }
}

pub fn mime_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

static LAST_SWEEP: AtomicI64 = AtomicI64::new(0);

/// Removes files older than a week, at most once an hour.
fn sweep(dir: &Path) {
    let now = chrono::Utc::now().timestamp();
    let last = LAST_SWEEP.load(Ordering::Relaxed);
    if now - last < 3600 || LAST_SWEEP.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_err() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let old =
            e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > KEEP);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Saves a file under a random name and returns the name.
pub fn save(dir: &Path, bytes: &[u8], mime: &str) -> Result<String> {
    std::fs::create_dir_all(dir).with_context(|| format!("cannot create {}", dir.display()))?;
    sweep(dir);
    let name = format!("{}.{}", uuid::Uuid::new_v4().simple(), ext(mime));
    std::fs::write(dir.join(&name), bytes).with_context(|| format!("cannot write {name}"))?;
    Ok(name)
}

/// A saved file's path; only names `save` makes are accepted.
pub fn path_of(dir: &Path, name: &str) -> Option<PathBuf> {
    let (stem, ext) = name.split_once('.')?;
    let ok = stem.len() == 32
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
        && !ext.is_empty()
        && ext.bytes().all(|b| b.is_ascii_alphanumeric());
    ok.then(|| dir.join(name)).filter(|p| p.is_file())
}

/// Where clients reach HiBox, from the request that asked.
pub fn public_base(h: &HeaderMap) -> Option<String> {
    let get = |k: &str| {
        h.get(k)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let host = get("x-forwarded-host").or_else(|| get("host"))?;
    if !host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')) {
        return None;
    }
    let proto = get("x-forwarded-proto").filter(|p| matches!(*p, "http" | "https")).unwrap_or("http");
    Some(format!("{proto}://{host}"))
}

pub fn url(base: Option<&str>, name: &str) -> String {
    format!("{}/v1/media/{name}", base.unwrap_or(""))
}

// ------------------------------------------------------------------ generation

/// The account's tunnel; a refused token is minted again once.
async fn tunnel(app: &App, acct: &Account) -> Result<Arc<Tunnel>> {
    match account::tunnel(acct).await {
        Err(e) if e.downcast_ref::<Refused>().is_some() => {
            let Some(arc) = app.pool.all().into_iter().find(|a| a.id == acct.id) else { return Err(e) };
            crate::oauth::ensure_fresh(app, &arc, chrono::Duration::minutes(5), true).await?;
            account::forget(&acct.id);
            account::tunnel(acct).await
        }
        r => r,
    }
}

fn outcome_err(e: anyhow::Error) -> (u16, Value) {
    let status = if e.downcast_ref::<Refused>().is_some() { 401 } else { 502 };
    fail(status, format!("{e:#}"))
}

/// "1792x1024" → "16:9"-style hint.
fn aspect(size: &str) -> Option<String> {
    let (w, h) = size.split_once(['x', 'X', '*'])?;
    let (w, h): (u64, u64) = (w.trim().parse().ok()?, h.trim().parse().ok()?);
    if w == 0 || h == 0 {
        return None;
    }
    let ratios = [(1, 1), (16, 9), (9, 16), (4, 3), (3, 4), (3, 2), (2, 3), (21, 9)];
    let r = w as f64 / h as f64;
    let (a, b) = ratios
        .iter()
        .min_by(|x, y| {
            let dx = (x.0 as f64 / x.1 as f64 - r).abs();
            let dy = (y.0 as f64 / y.1 as f64 - r).abs();
            dx.total_cmp(&dy)
        })
        .copied()?;
    Some(format!("{a}:{b}"))
}

pub fn image_prompt(body: &Value) -> String {
    let mut p = format!("Create an image: {}", body["prompt"].as_str().unwrap_or("").trim());
    if let Some(a) = body["size"].as_str().and_then(aspect) {
        p.push_str(&format!("\nAspect ratio: {a}."));
    }
    p
}

pub fn video_prompt(body: &Value) -> String {
    let mut p = format!("Create a video: {}", body["prompt"].as_str().unwrap_or("").trim());
    let secs = body["seconds"].as_u64().or_else(|| body["seconds"].as_str().and_then(|s| s.parse().ok()));
    if let Some(s) = body["duration"].as_u64().or(secs) {
        p.push_str(&format!("\nLength: about {s} seconds."));
    }
    if let Some(a) = body["size"].as_str().and_then(aspect).or_else(|| body["aspect_ratio"].as_str().map(String::from))
    {
        p.push_str(&format!("\nAspect ratio: {a}."));
    }
    p
}

/// Runs one turn and fetches the files of `kind` it made.
async fn make(
    tunnel: &Arc<Tunnel>,
    prompt: &str,
    kind: &str,
    deadline: Duration,
) -> Result<Vec<(turn::Media, String, Vec<u8>)>> {
    let out = turn::run(tunnel.clone(), prompt, deadline).await?;
    let wanted: Vec<_> = out.media.iter().filter(|m| m.kind == kind).cloned().collect();
    if wanted.is_empty() {
        let said: String = out.text.chars().take(300).collect();
        bail!("muse.ai made no {kind}: {said}");
    }
    let mut files = Vec::new();
    for m in wanted {
        let (mime, bytes) = turn::download(tunnel, &m.path, Duration::from_secs(300)).await?;
        let mime = if mime.starts_with(kind) { mime } else { m.mime.clone() };
        files.push((m, mime, bytes));
    }
    Ok(files)
}

/// `/v1/images/generations` on a muse.ai account.
pub async fn image(app: &App, acct: &Account, headers: &HeaderMap, body: &Value) -> Outcome {
    if !body["image"].is_null() || body["images"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(fail(400, "muse.ai accounts can't take reference images through HiBox yet"));
    }
    let n = body["n"].as_u64().unwrap_or(1).clamp(1, 4) as usize;
    let tunnel = tunnel(app, acct).await.map_err(outcome_err)?;
    let prompt = image_prompt(body);
    let runs = futures::future::join_all((0..n).map(|_| make(&tunnel, &prompt, "image", IMAGE_DEADLINE))).await;
    let mut files = Vec::new();
    let mut last_err = None;
    for r in runs {
        match r {
            Ok(f) => files.extend(f),
            Err(e) => last_err = Some(e),
        }
    }
    if files.is_empty() {
        return Err(outcome_err(last_err.unwrap_or_else(|| anyhow::anyhow!("muse.ai made no image"))));
    }
    files.truncate(n);
    let as_url = body["response_format"] == "url";
    let store = dir(&app.cfg().auth_dir());
    let base = public_base(headers);
    let mut data = Vec::new();
    for (m, mime, bytes) in files {
        let mut item = if as_url {
            let name = save(&store, &bytes, &mime).map_err(|e| fail(500, format!("{e:#}")))?;
            json!({ "url": url(base.as_deref(), &name) })
        } else {
            json!({ "b64_json": base64::engine::general_purpose::STANDARD.encode(&bytes) })
        };
        item["mime_type"] = mime.into();
        if let (Some(w), Some(h)) = (m.width, m.height) {
            item["width"] = w.into();
            item["height"] = h.into();
        }
        data.push(item);
    }
    Ok(json!({ "created": chrono::Utc::now().timestamp(), "data": data }))
}

/// One video on a muse.ai account: `{url, mime, width, height}`, muse2api's result.
pub async fn video(app: &App, acct: &Account, headers: &HeaderMap, body: &Value) -> Outcome {
    if !body["image"].is_null() || !body["input_reference"].is_null() {
        return Err(fail(400, "muse.ai accounts can't take a first-frame image through HiBox yet"));
    }
    let tunnel = tunnel(app, acct).await.map_err(outcome_err)?;
    let files = make(&tunnel, &video_prompt(body), "video", VIDEO_DEADLINE).await.map_err(outcome_err)?;
    let (m, mime, bytes) = files.into_iter().next().expect("make returns at least one");
    let name = save(&dir(&app.cfg().auth_dir()), &bytes, &mime).map_err(|e| fail(500, format!("{e:#}")))?;
    Ok(json!({
        "url": url(public_base(headers).as_deref(), &name),
        "mime": mime, "width": m.width, "height": m.height, "bytes": bytes.len(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_files_are_found_by_their_names_only() {
        let d = std::env::temp_dir().join(format!("hibox-muse-media-{}", uuid::Uuid::new_v4().simple()));
        let name = save(&d, b"x", "video/mp4").unwrap();
        assert!(name.ends_with(".mp4"));
        assert!(path_of(&d, &name).is_some());
        assert_eq!(mime_of(&name), "video/mp4");
        assert!(path_of(&d, "../config.yaml").is_none());
        assert!(path_of(&d, &format!("{}.mp4", "0".repeat(32))).is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn links_use_the_address_the_client_used() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:8317".parse().unwrap());
        assert_eq!(public_base(&h).as_deref(), Some("http://127.0.0.1:8317"));
        h.insert("x-forwarded-host", "hibox.example".parse().unwrap());
        h.insert("x-forwarded-proto", "https".parse().unwrap());
        assert_eq!(url(public_base(&h).as_deref(), "a.mp4"), "https://hibox.example/v1/media/a.mp4");
        h.insert("x-forwarded-host", "evil/\"x".parse().unwrap());
        assert_eq!(public_base(&h), None);
    }

    #[test]
    fn prompts_carry_size_and_length() {
        assert_eq!(aspect("1792x1024").as_deref(), Some("16:9"));
        assert_eq!(aspect("1024x1024").as_deref(), Some("1:1"));
        assert_eq!(
            video_prompt(&json!({"prompt":"a fox","seconds":"20","size":"720x1280"})),
            "Create a video: a fox\nLength: about 20 seconds.\nAspect ratio: 9:16."
        );
        assert_eq!(image_prompt(&json!({"prompt":" a cat "})), "Create an image: a cat");
    }
}
