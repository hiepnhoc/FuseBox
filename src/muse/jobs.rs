//! Background image and video jobs, polled the way muse2api's clients poll:
//! `{id, object, status: queued|running|succeeded|failed, progress, created_at,
//! model, result, error}`.

use std::collections::HashMap;
use std::future::Future;
use std::sync::LazyLock;

use parking_lot::Mutex;
use serde_json::{Value, json};

use crate::media::Outcome;

#[derive(Clone)]
struct Job {
    kind: &'static str,
    model: String,
    status: &'static str,
    progress: u8,
    created_at: i64,
    result: Value,
    error: Value,
}

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Default::default);
const KEEP_SECONDS: i64 = 24 * 3600;

pub const PREFIX: &str = "muse_";

fn view(id: &str, j: &Job) -> Value {
    let object = if j.kind == "video" { "video" } else { "image.task" };
    let mut v = json!({
        "id": id, "task_id": id, "object": object, "status": j.status, "progress": j.progress,
        "created_at": j.created_at, "model": j.model, "result": j.result, "error": j.error,
    });
    // Sora-style clients read the file's address at the top.
    if let Some(u) = j.result["url"].as_str() {
        v["url"] = u.into();
    }
    v
}

/// Starts `work` in the background and returns the job's first view.
pub fn submit<F>(kind: &'static str, model: &str, work: F) -> Value
where
    F: Future<Output = Outcome> + Send + 'static,
{
    let id = format!("{PREFIX}{kind}_{}", uuid::Uuid::new_v4().simple());
    let now = chrono::Utc::now().timestamp();
    let job = Job {
        kind,
        model: model.to_string(),
        status: "queued",
        progress: 0,
        created_at: now,
        result: Value::Null,
        error: Value::Null,
    };
    let first = view(&id, &job);
    {
        let mut jobs = JOBS.lock();
        jobs.retain(|_, j| now - j.created_at < KEEP_SECONDS);
        jobs.insert(id.clone(), job);
    }
    tokio::spawn(async move {
        if let Some(j) = JOBS.lock().get_mut(&id) {
            j.status = "running";
            j.progress = 10;
        }
        let out = work.await;
        if let Some(j) = JOBS.lock().get_mut(&id) {
            match out {
                Ok(v) => {
                    j.status = "succeeded";
                    j.progress = 100;
                    j.result = v;
                }
                Err((status, body)) => {
                    j.status = "failed";
                    let msg = body["error"]["message"].as_str().unwrap_or("failed").to_string();
                    j.error = json!({ "message": msg, "code": status });
                }
            }
        }
    });
    first
}

/// A job of `kind` (any kind when `None`).
pub fn get(id: &str, kind: Option<&str>) -> Option<Value> {
    let jobs = JOBS.lock();
    let j = jobs.get(id)?;
    if kind.is_some_and(|k| k != j.kind) {
        return None;
    }
    Some(view(id, j))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_job_runs_in_the_background_and_reports_its_result() {
        let first = submit("video", "muse-video", async { Ok(json!({"url":"http://h/v1/media/a.mp4"})) });
        assert_eq!(first["status"], "queued");
        assert_eq!(first["object"], "video");
        let id = first["id"].as_str().unwrap().to_string();
        assert!(id.starts_with("muse_video_"));
        for _ in 0..50 {
            if get(&id, Some("video")).unwrap()["status"] == "succeeded" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let done = get(&id, None).unwrap();
        assert_eq!(done["status"], "succeeded");
        assert_eq!(done["url"], "http://h/v1/media/a.mp4");
        assert!(get(&id, Some("image")).is_none());
    }

    #[tokio::test]
    async fn a_failed_job_says_why() {
        let first = submit("image", "muse-image", async { Err((502, json!({"error":{"message":"no image"}}))) });
        let id = first["id"].as_str().unwrap().to_string();
        for _ in 0..50 {
            if get(&id, None).unwrap()["status"] == "failed" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let v = get(&id, Some("image")).unwrap();
        assert_eq!(v["status"], "failed");
        assert_eq!(v["error"]["message"], "no image");
        assert_eq!(v["object"], "image.task");
    }
}
