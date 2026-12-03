//! One job on a Muse agent: a fresh thread, one message, every reply until the
//! agent is done, then the thread is deleted.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

use super::tunnel::{Lines, Tunnel};

/// A file the agent made, in its VM's workspace.
#[derive(Debug, Clone, PartialEq)]
pub struct Media {
    /// `image` or `video`.
    pub kind: String,
    pub mime: String,
    /// Workspace path, without `sandbox://`.
    pub path: String,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub bytes: Option<u64>,
}

#[derive(Debug, Default, Clone)]
pub struct Outcome {
    pub text: String,
    pub media: Vec<Media>,
    pub model: Option<String>,
}

/// Collects one thread's events into text and media.
#[derive(Default)]
pub struct Collector {
    out: Outcome,
    /// Text of the message being written, by message id, in order.
    current: Option<String>,
    done_messages: usize,
    pub finished: bool,
}

fn strip_sandbox(p: &str) -> String {
    p.trim_start_matches("sandbox://").trim_start_matches('/').to_string()
}

impl Collector {
    fn add_media(&mut self, kind: &str, item: &Value) {
        let Some(path) = item["path"].as_str().map(strip_sandbox).filter(|p| !p.is_empty()) else { return };
        if item["missing"] == true || self.out.media.iter().any(|m| m.path == path) {
            return;
        }
        self.out.media.push(Media {
            kind: kind.to_string(),
            mime: item["mime"].as_str().or(item["mime_type"].as_str()).unwrap_or("").to_string(),
            path,
            width: item["width"].as_u64(),
            height: item["height"].as_u64(),
            bytes: item["byte_len"].as_u64().or(item["size_bytes"].as_u64()),
        });
    }

    /// Takes one subscription line; returns new text to stream on, if any.
    pub fn push(&mut self, line: &Value) -> Option<String> {
        let p = &line["payload"];
        match line["event"].as_str()? {
            "delta.message_start" => {
                if let Some(m) = p["metadata"]["model"].as_str() {
                    self.out.model = Some(m.to_string());
                }
                let id = p["message_id"].as_str().unwrap_or_default().to_string();
                if self.current.as_deref() != Some(id.as_str()) {
                    self.current = Some(id);
                    if !self.out.text.is_empty() && !self.out.text.ends_with("\n\n") {
                        let sep = if self.out.text.ends_with('\n') { "\n" } else { "\n\n" };
                        self.out.text.push_str(sep);
                        return Some(sep.to_string());
                    }
                }
                None
            }
            "delta.text_append" => {
                let t = p["text"].as_str().filter(|t| !t.is_empty())?;
                self.out.text.push_str(t);
                Some(t.to_string())
            }
            "delta.presentation" => {
                let data = &p["data"];
                for (key, kind) in [("images", "image"), ("videos", "video")] {
                    for item in data[key].as_array().into_iter().flatten() {
                        self.add_media(kind, item);
                    }
                }
                None
            }
            "delta.message_done" => {
                self.done_messages += 1;
                for r in p["resources"].as_array().into_iter().flatten() {
                    let meta: Value =
                        r["metadata"].as_str().and_then(|m| serde_json::from_str(m).ok()).unwrap_or_default();
                    let kind = r["kind"].as_str().unwrap_or("");
                    if matches!(kind, "image" | "video") {
                        let mut item = meta;
                        if item["path"].is_null() {
                            item["path"] = r["uri"].clone();
                        }
                        if item["mime"].is_null() {
                            item["mime"] = r["mime_type"].clone();
                        }
                        self.add_media(kind, &item);
                    }
                }
                None
            }
            "task.status" => {
                if p["status"] == "completed" && self.done_messages > 0 {
                    self.finished = true;
                }
                None
            }
            _ => None,
        }
    }

    pub fn outcome(self) -> Outcome {
        self.out
    }

    pub fn answered(&self) -> bool {
        self.done_messages > 0
    }
}

/// How long the agent may stay quiet once it has answered before the turn counts as over.
const SETTLE: Duration = Duration::from_secs(20);

/// One message in its own thread, read as it streams.
pub struct Turn {
    tunnel: Arc<Tunnel>,
    session: String,
    lines: Lines,
    c: Collector,
    stop: tokio::time::Instant,
    deadline: Duration,
    deleted: bool,
    /// Subscriptions sent again after muse.ai said it had no such thread yet.
    resubscribed: u32,
}

/// How often a turn subscribes again when muse.ai answers 404: a VM that has just woken
/// up can take the subscription before the thread it names exists.
const RESUBSCRIBE: u32 = 10;

fn delete_later(tunnel: Arc<Tunnel>, session: String) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move { delete(&tunnel, &session).await });
}

async fn delete(tunnel: &Tunnel, session: &str) {
    let del = json!({ "method": "/api/session/delete", "session_id": session });
    if let Err(e) = tunnel.call("POST", "/session/delete", Some(&del), Duration::from_secs(10)).await {
        tracing::debug!("muse.ai thread cleanup failed: {e:#}");
    }
}

impl Turn {
    /// Sends `message` in a new thread once muse.ai has accepted it.
    pub async fn start(tunnel: Arc<Tunnel>, message: &str, deadline: Duration) -> Result<Turn> {
        let session = uuid::Uuid::new_v4().to_string();
        let body = json!({ "message": message, "session_id": session, "timezone": "UTC" });
        let mut ack = tunnel.send("POST", "/chat/stream", Some(&body))?;
        // Subscribing straight away catches the thread from its first event.
        let sub = match tunnel.send("POST", "/chat/subscribe", Some(&json!({ "session_id": session }))) {
            Ok(s) => s,
            Err(e) => {
                delete_later(tunnel, session);
                return Err(e);
            }
        };
        let accepted = async {
            let first = tokio::time::timeout(Duration::from_secs(60), ack.all())
                .await
                .map_err(|_| anyhow!("muse.ai did not accept the message in time"))??;
            if ack.status != 200 {
                bail!("muse.ai refused the message ({}): {}", ack.status, String::from_utf8_lossy(&first));
            }
            Ok(first)
        }
        .await;
        let first = match accepted {
            Ok(f) => f,
            Err(e) => {
                delete_later(tunnel, session);
                return Err(e);
            }
        };
        // muse.ai names the thread it made; it is ours, unless it chose another.
        let session = serde_json::from_slice::<Value>(&first)
            .ok()
            .and_then(|v| v["session_id"].as_str().filter(|s| !s.is_empty()).map(String::from))
            .unwrap_or(session);
        Ok(Turn {
            tunnel,
            session,
            lines: sub.lines(),
            c: Collector::default(),
            stop: tokio::time::Instant::now() + deadline,
            deadline,
            deleted: false,
            resubscribed: 0,
        })
    }

    /// The next piece of text; `None` once the agent is done.
    pub async fn next(&mut self) -> Result<Option<String>> {
        loop {
            if self.c.finished {
                return Ok(None);
            }
            let now = tokio::time::Instant::now();
            if now >= self.stop {
                if self.c.answered() {
                    return Ok(None);
                }
                bail!("muse.ai did not answer within {} s", self.deadline.as_secs());
            }
            let left = self.stop - now;
            let wait = if self.c.answered() { SETTLE.min(left) } else { left };
            let line = match tokio::time::timeout(wait, self.lines.next()).await {
                Ok(r) => r?,
                Err(_) if self.c.answered() => return Ok(None),
                Err(_) => bail!("muse.ai did not answer within {} s", self.deadline.as_secs()),
            };
            let status = self.lines.status();
            if status == 404 && !self.c.answered() && self.resubscribed < RESUBSCRIBE {
                self.resubscribed += 1;
                tracing::debug!(attempt = self.resubscribed, "muse.ai has no such thread yet; subscribing again");
                tokio::time::sleep(Duration::from_secs(1)).await;
                let body = json!({ "session_id": self.session });
                self.lines = self.tunnel.send("POST", "/chat/subscribe", Some(&body))?.lines();
                continue;
            }
            let Some(line) = line else {
                if self.c.answered() {
                    return Ok(None);
                }
                bail!("muse.ai ended the reply without an answer");
            };
            if self.lines.status() != 0 && self.lines.status() != 200 {
                bail!("muse.ai subscription failed ({})", self.lines.status());
            }
            if let Some(t) = self.c.push(&line) {
                return Ok(Some(t));
            }
        }
    }

    pub fn tunnel(&self) -> &Arc<Tunnel> {
        &self.tunnel
    }

    /// What the agent said and made; the thread is deleted.
    pub async fn finish(mut self) -> Result<Outcome> {
        self.deleted = true;
        delete(&self.tunnel, &self.session).await;
        if !self.c.answered() {
            bail!("muse.ai ended the reply without an answer");
        }
        Ok(std::mem::take(&mut self.c).outcome())
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        // A client that went away still leaves no thread behind.
        if !self.deleted {
            delete_later(self.tunnel.clone(), self.session.clone());
        }
    }
}

/// Runs `message` in a new thread to the end.
pub async fn run(tunnel: Arc<Tunnel>, message: &str, deadline: Duration) -> Result<Outcome> {
    let mut turn = Turn::start(tunnel, message, deadline).await?;
    while turn.next().await?.is_some() {}
    turn.finish().await
}

/// Downloads a workspace file the agent made.
pub async fn download(tunnel: &Tunnel, path: &str, wait: Duration) -> Result<(String, Vec<u8>)> {
    let encoded: String = path
        .split('/')
        .map(|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>())
        .collect::<Vec<_>>()
        .join("/");
    let mut reply = tunnel.send("GET", &format!("/media/raw/{encoded}"), None)?;
    let bytes =
        tokio::time::timeout(wait, reply.all()).await.map_err(|_| anyhow!("muse.ai media download timed out"))??;
    if reply.status != 200 {
        bail!(
            "muse.ai media download failed ({}): {}",
            reply.status,
            String::from_utf8_lossy(&bytes[..bytes.len().min(200)])
        );
    }
    let mime = reply.header("content-type").unwrap_or("application/octet-stream").to_string();
    Ok((mime, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(event: &str, payload: Value) -> Value {
        json!({ "event": event, "payload": payload, "type": "event" })
    }

    #[test]
    fn a_turn_collects_text_media_and_ends_when_the_task_completes() {
        let mut c = Collector::default();
        assert_eq!(c.push(&ev("task.status", json!({"status":"running"}))), None);
        c.push(&ev("delta.message_start", json!({"message_id":"m1","metadata":{"model":"Muse Spark"}})));
        assert_eq!(
            c.push(&ev("delta.text_append", json!({"message_id":"m1","text":"Here it is"}))).as_deref(),
            Some("Here it is")
        );
        c.push(&ev(
            "delta.presentation",
            json!({"kind":"video","data":{"videos":[{"path":"sandbox://workspace/imagine_media/a.mp4","mime":"video/mp4","width":960,"height":960,"byte_len":3586912}]}}),
        ));
        c.push(&ev(
            "delta.message_done",
            json!({"message_id":"m1","resources":[{"kind":"video","uri":"sandbox://workspace/imagine_media/a.mp4","mime_type":"video/mp4","metadata":"{\"path\":\"workspace/imagine_media/a.mp4\"}"}]}),
        ));
        assert!(!c.finished);
        assert_eq!(c.push(&ev("delta.message_start", json!({"message_id":"m2"}))).as_deref(), Some("\n\n"));
        c.push(&ev("delta.text_append", json!({"message_id":"m2","text":"It's 10 seconds long."})));
        c.push(&ev("delta.message_done", json!({"message_id":"m2","resources":[]})));
        c.push(&ev("task.status", json!({"status":"completed"})));
        assert!(c.finished);
        let out = c.outcome();
        assert_eq!(out.text, "Here it is\n\nIt's 10 seconds long.");
        assert_eq!(out.model.as_deref(), Some("Muse Spark"));
        assert_eq!(
            out.media,
            vec![Media {
                kind: "video".into(),
                mime: "video/mp4".into(),
                path: "workspace/imagine_media/a.mp4".into(),
                width: Some(960),
                height: Some(960),
                bytes: Some(3586912),
            }]
        );
    }

    #[test]
    fn a_completed_task_before_any_answer_does_not_end_the_turn() {
        let mut c = Collector::default();
        c.push(&ev("task.status", json!({"status":"completed"})));
        assert!(!c.finished && !c.answered());
    }

    #[test]
    fn resources_alone_still_name_the_media() {
        let mut c = Collector::default();
        c.push(&ev(
            "delta.message_done",
            json!({"resources":[{"kind":"image","uri":"sandbox://workspace/x.webp","mime_type":"image/webp","metadata":"{}"}]}),
        ));
        assert_eq!(c.outcome().media[0].path, "workspace/x.webp");
    }
}
