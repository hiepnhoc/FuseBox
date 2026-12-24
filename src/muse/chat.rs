//! `/v1/chat/completions` on a muse.ai account. The proxy treats muse.ai like any
//! Chat upstream; instead of an HTTP call, `send` runs a turn on the account's
//! tunnel and answers with the OpenAI Chat response (or its SSE stream) it would
//! have got from one.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use serde_json::{Value, json};

use super::account;
use super::media;
use super::tunnel::Refused;
use super::turn::{Outcome, Turn};
use crate::accounts::Account;
use crate::state::App;
use crate::upstream::{Prepared, Target};

pub const URL: &str = "muse://chat";
/// Carries the address clients reach HiBox at, for links to generated media.
const BASE_HEADER: &str = "x-hibox-media-base";
/// A chat can ask for a video, which takes minutes.
const DEADLINE: Duration = Duration::from_secs(15 * 60);

pub fn prepare(t: &Target, mut body: Value) -> Prepared {
    body["model"] = t.model.into();
    let headers = media::public_base(t.client_headers).map(|b| vec![(BASE_HEADER.to_string(), b)]).unwrap_or_default();
    Prepared { url: URL.into(), headers, body, raw: None, tool_restore: None }
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| match p["type"].as_str() {
                Some("text") | Some("input_text") | None => p["text"].as_str().map(String::from),
                Some("image_url") | Some("input_image") | Some("image") => Some("[an image was attached]".into()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The conversation as one message: the agent keeps no context between HiBox's
/// threads, so earlier turns travel as a transcript.
pub fn prompt(body: &Value) -> Result<String, String> {
    let messages = body["messages"].as_array().filter(|m| !m.is_empty()).ok_or("`messages` is required")?;
    let turns: Vec<(String, String)> = messages
        .iter()
        .map(|m| (m["role"].as_str().unwrap_or("user").to_string(), text_of(&m["content"]).trim().to_string()))
        .filter(|(_, t)| !t.is_empty())
        .collect();
    match turns.as_slice() {
        [] => Err("the messages hold no text".into()),
        [(role, text)] if role == "user" => Ok(text.clone()),
        _ => Ok(turns.iter().map(|(role, text)| format!("[{role}]\n{text}")).collect::<Vec<_>>().join("\n\n")),
    }
}

fn reply(status: u16, content_type: &str, body: reqwest::Body) -> reqwest::Response {
    let r = axum::http::Response::builder()
        .status(status)
        .header("content-type", content_type)
        .body(body)
        .expect("a valid response");
    reqwest::Response::from(r)
}

fn error(status: u16, message: &str) -> reqwest::Response {
    let kind = if status == 401 { "authentication_error" } else { "upstream_error" };
    let body = json!({ "error": { "message": message, "type": kind, "code": status } });
    reply(status, "application/json", body.to_string().into())
}

/// A refused token answers 401, so the proxy mints a new one and tries again.
fn failure(e: &anyhow::Error) -> reqwest::Response {
    let status = if e.downcast_ref::<Refused>().is_some() { 401 } else { 502 };
    error(status, &format!("{e:#}"))
}

/// Answers one Chat request on `acct`; never an `Err`, failures come back as statuses.
pub async fn send(
    app: Arc<App>,
    acct: Arc<Account>,
    headers: Vec<(String, String)>,
    payload: Bytes,
) -> reqwest::Result<reqwest::Response> {
    let body: Value = serde_json::from_slice(&payload).unwrap_or_default();
    let prompt = match prompt(&body) {
        Ok(p) => p,
        Err(m) => return Ok(error(400, &m)),
    };
    let model = body["model"].as_str().unwrap_or("muse-chat").to_string();
    let base = headers.iter().find(|(k, _)| k == BASE_HEADER).map(|(_, v)| v.clone());
    let dir = media::dir(&app.cfg().auth_dir());
    let tunnel = match account::tunnel(&acct).await {
        Ok(t) => t,
        Err(e) => return Ok(failure(&e)),
    };
    let turn = match Turn::start(tunnel.clone(), &prompt, DEADLINE).await {
        Ok(t) => t,
        Err(e) => {
            if tunnel.closed().is_some() {
                account::forget(&acct.id);
            }
            return Ok(failure(&e));
        }
    };
    let ctx = Ctx { model, base, dir, id: format!("chatcmpl-{}", uuid::Uuid::new_v4().simple()) };
    Ok(if body["stream"] == true { stream(turn, ctx) } else { whole(turn, ctx).await })
}

struct Ctx {
    model: String,
    base: Option<String>,
    dir: PathBuf,
    id: String,
}

impl Ctx {
    fn chunk(&self, delta: Value, finish: Option<&str>) -> Bytes {
        let v = json!({
            "id": self.id, "object": "chat.completion.chunk", "created": chrono::Utc::now().timestamp(),
            "model": self.model,
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
        });
        Bytes::from(format!("data: {v}\n\n"))
    }
}

/// Links to what the agent made, saved where `/v1/media/{name}` serves it.
async fn media_links(turn_tunnel: &super::tunnel::Tunnel, out: &Outcome, ctx: &Ctx) -> String {
    let mut links = Vec::new();
    for m in &out.media {
        match super::turn::download(turn_tunnel, &m.path, Duration::from_secs(300)).await {
            Ok((mime, bytes)) => match media::save(&ctx.dir, &bytes, &mime) {
                Ok(name) => {
                    let url = media::url(ctx.base.as_deref(), &name);
                    links.push(if m.kind == "video" { format!("[video]({url})") } else { format!("![image]({url})") });
                }
                Err(e) => tracing::warn!("muse.ai media not saved: {e:#}"),
            },
            Err(e) => tracing::warn!("muse.ai media download failed: {e:#}"),
        }
    }
    if links.is_empty() { String::new() } else { format!("\n\n{}", links.join("\n")) }
}

async fn whole(mut turn: Turn, ctx: Ctx) -> reqwest::Response {
    let tunnel = turn.tunnel().clone();
    loop {
        match turn.next().await {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(e) => return failure(&e),
        }
    }
    let out = match turn.finish().await {
        Ok(o) => o,
        Err(e) => return failure(&e),
    };
    let text = format!("{}{}", out.text, media_links(&tunnel, &out, &ctx).await);
    let v = json!({
        "id": ctx.id, "object": "chat.completion", "created": chrono::Utc::now().timestamp(), "model": ctx.model,
        "choices": [{ "index": 0, "message": { "role": "assistant", "content": text }, "finish_reason": "stop" }],
        "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 },
    });
    reply(200, "application/json", v.to_string().into())
}

fn stream(mut turn: Turn, ctx: Ctx) -> reqwest::Response {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Bytes>(64);
    tokio::spawn(async move {
        let tunnel = turn.tunnel().clone();
        if tx.send(ctx.chunk(json!({ "role": "assistant", "content": "" }), None)).await.is_err() {
            return;
        }
        let failed = loop {
            match turn.next().await {
                Ok(Some(t)) => {
                    // A client that went away drops the turn, which deletes its thread.
                    if tx.send(ctx.chunk(json!({ "content": t }), None)).await.is_err() {
                        return;
                    }
                }
                Ok(None) => break None,
                Err(e) => break Some(e),
            }
        };
        let finished = match failed {
            Some(e) => Err(e),
            None => turn.finish().await,
        };
        match finished {
            Ok(out) => {
                let links = media_links(&tunnel, &out, &ctx).await;
                if !links.is_empty() {
                    let _ = tx.send(ctx.chunk(json!({ "content": links }), None)).await;
                }
                let _ = tx.send(ctx.chunk(json!({}), Some("stop"))).await;
            }
            Err(e) => {
                let v = json!({ "error": { "message": format!("{e:#}"), "type": "upstream_error" } });
                let _ = tx.send(Bytes::from(format!("data: {v}\n\n"))).await;
            }
        }
        let _ = tx.send(Bytes::from_static(b"data: [DONE]\n\n")).await;
    });
    let body = futures::stream::poll_fn(move |cx| rx.poll_recv(cx).map(|b| b.map(Ok::<Bytes, std::io::Error>)));
    reply(200, "text/event-stream", reqwest::Body::wrap_stream(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_user_message_goes_as_it_is() {
        let body = json!({"messages":[{"role":"user","content":"Draw a cat"}]});
        assert_eq!(prompt(&body).unwrap(), "Draw a cat");
    }

    #[test]
    fn a_conversation_goes_as_a_transcript() {
        let body = json!({"messages":[
            {"role":"system","content":"Be brief."},
            {"role":"user","content":[{"type":"text","text":"Hi"}]},
            {"role":"assistant","content":"Hello!"},
            {"role":"user","content":[{"type":"text","text":"A fox?"},{"type":"image_url","image_url":{"url":"data:x"}}]}
        ]});
        assert_eq!(
            prompt(&body).unwrap(),
            "[system]\nBe brief.\n\n[user]\nHi\n\n[assistant]\nHello!\n\n[user]\nA fox?\n[an image was attached]"
        );
        assert!(prompt(&json!({"messages":[]})).is_err());
    }

    #[tokio::test]
    async fn replies_are_plain_responses_the_proxy_can_read() {
        let r = error(401, "refused");
        assert_eq!(r.status().as_u16(), 401);
        let v: Value = r.json().await.unwrap();
        assert_eq!(v["error"]["message"], "refused");
    }
}
