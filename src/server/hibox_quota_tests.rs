//! What a client hears when its key is out of budget, too fast, or sent in the URL.

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use chrono::Utc;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::*;
use crate::config::{Config, NamedClient};

fn app(change: impl FnOnce(&mut Config)) -> Arc<App> {
    let client =
        |id: &str| NamedClient { id: id.into(), label: id.into(), key: format!("fbx_{id}"), ..Default::default() };
    let mut cfg = Config {
        auth_dir: "/nonexistent".into(),
        named_clients: vec![
            NamedClient { tokens_per_day: Some(1000), ..client("spent") },
            NamedClient { requests_per_minute: Some(1), ..client("fast") },
            client("plain"),
        ],
        ..Default::default()
    };
    change(&mut cfg);
    App::new(cfg, "/nonexistent/config.yaml".into())
}

async fn send(app: &Arc<App>, req: Request<Body>) -> (StatusCode, HeaderMap, Value) {
    let resp = router(app.clone()).oneshot(req).await.unwrap();
    let (status, headers) = (resp.status(), resp.headers().clone());
    let bytes = to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    (status, headers, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn ask(path: &str, key: &str) -> Request<Body> {
    Request::post(path)
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"model": "claude-sonnet-5-5", "messages": [], "input": []}).to_string()))
        .unwrap()
}

#[tokio::test]
async fn a_spent_budget_tells_the_client_not_to_retry_and_when_it_resets() {
    let app = app(|_| {});
    app.clients.seed_client_for_test("spent", 1000, 0, 0, 0);
    let now = Utc::now().timestamp();
    for path in ["/v1/chat/completions", "/v1/responses"] {
        let (status, headers, body) = send(&app, ask(path, "fbx_spent")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{path}: {body}");
        assert_eq!(headers.get("x-should-retry").and_then(|v| v.to_str().ok()), Some("false"), "{path}");
        assert!(headers.get(header::RETRY_AFTER).is_none(), "{path}: a client would sleep until midnight");
        assert_eq!(body["error"]["type"], "usage_limit_reached", "{path}");
        let resets = body["error"]["resets_at"].as_i64().unwrap();
        assert!(resets > now && resets <= now + 25 * 3600 + 5, "{path}: {resets}");
        assert!(body["error"]["message"].as_str().unwrap().contains("it resets at midnight ("), "{path}: {body}");
    }
    let (status, headers, body) = send(&app, ask("/v1/messages", "fbx_spent")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(headers.get("x-should-retry").and_then(|v| v.to_str().ok()), Some("false"));
    assert!(headers.get(header::RETRY_AFTER).is_none());
    assert_eq!(body["type"], "error");
    assert_eq!(body["error"]["type"], "rate_limit_error");
    assert!(body["error"]["message"].as_str().unwrap().contains("it resets at midnight ("), "{body}");
}

#[tokio::test]
async fn too_fast_is_a_short_wait_and_stays_retryable() {
    let app = app(|_| {});
    // The first request is let in (and fails further on: there is no account).
    assert_ne!(send(&app, ask("/v1/chat/completions", "fbx_fast")).await.0, StatusCode::TOO_MANY_REQUESTS);
    let (status, headers, body) = send(&app, ask("/v1/chat/completions", "fbx_fast")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
    let wait: u64 = headers.get(header::RETRY_AFTER).unwrap().to_str().unwrap().parse().unwrap();
    assert!((1..=60).contains(&wait), "{wait}");
    assert!(headers.get("x-should-retry").is_none());
    assert_ne!(body["error"]["type"], "usage_limit_reached");
    assert!(body["error"].get("resets_at").is_none());
}

#[tokio::test]
async fn a_key_in_the_url_works_until_the_owner_switches_it_off() {
    let models = |query: &str, key: Option<&str>| {
        let mut req = Request::get(format!("/v1/models{query}"));
        if let Some(key) = key {
            req = req.header("x-goog-api-key", key);
        }
        req.body(Body::empty()).unwrap()
    };
    let open = app(|_| {});
    assert_eq!(send(&open, models("?key=fbx_plain", None)).await.0, StatusCode::OK);

    let closed = app(|cfg| cfg.allow_query_key = false);
    let (status, _, body) = send(&closed, models("?key=fbx_plain", None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(body["error"]["message"].as_str().unwrap().contains("in a header only"), "{body}");
    // The same key in a header is fine, whatever else the URL carries.
    assert_eq!(send(&closed, models("", Some("fbx_plain"))).await.0, StatusCode::OK);
    assert_eq!(send(&closed, models("?key=anything", Some("fbx_plain"))).await.0, StatusCode::OK);
    // The read-only status endpoint follows the same rule.
    let status = |query: &str| Request::get(format!("/v1/fusebox/status{query}")).body(Body::empty()).unwrap();
    assert_eq!(send(&closed, status("?key=fbx_plain")).await.0, StatusCode::UNAUTHORIZED);
    assert_ne!(send(&open, status("?key=fbx_plain")).await.0, StatusCode::UNAUTHORIZED);
}
