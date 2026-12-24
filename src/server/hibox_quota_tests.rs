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

fn limited(id: &str, usd: f64, every: &str, models: &[&str]) -> NamedClient {
    let line = crate::policy::limits::Limit {
        usd: Some(usd),
        tokens: None,
        requests: None,
        every: every.parse().unwrap(),
        models: models.iter().map(|m| m.to_string()).collect(),
    };
    NamedClient {
        id: id.into(),
        label: id.into(),
        key: format!("fbx_{id}"),
        limits: Some(vec![line]),
        ..Default::default()
    }
}

fn ask_for(path: &str, key: &str, model: &str) -> Request<Body> {
    Request::post(path)
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"model": model, "messages": [], "input": [], "max_tokens": 8}).to_string()))
        .unwrap()
}

const USD: u64 = 1_000_000_000;

#[tokio::test]
async fn a_spent_line_of_limits_answers_as_a_spent_budget_does() {
    let app = app(|cfg| cfg.named_clients.push(limited("paced", 2.0, "5h", &[])));
    app.clients.seed_window_for_test("paced", "claude-sonnet-5-5", Utc::now().timestamp_millis(), (0, 3 * USD, 1));
    let now = Utc::now().timestamp();
    for path in ["/v1/chat/completions", "/v1/responses"] {
        let (status, headers, body) = send(&app, ask(path, "fbx_paced")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{path}: {body}");
        assert_eq!(headers.get("x-should-retry").and_then(|v| v.to_str().ok()), Some("false"), "{path}");
        assert!(headers.get(header::RETRY_AFTER).is_none(), "{path}: a client would sleep for hours");
        assert_eq!(body["error"]["type"], "usage_limit_reached", "{path}");
        let resets = body["error"]["resets_at"].as_i64().unwrap();
        assert!(resets > now && resets <= now + 5 * 3600 + 15 * 60 + 5, "{path}: {resets}");
        let message = body["error"]["message"].as_str().unwrap();
        assert!(message.starts_with("this key used $3.00 of its $2.00 in 5 hours; it resets at "), "{path}: {message}");
    }
    let (status, headers, body) = send(&app, ask("/v1/messages", "fbx_paced")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(headers.get("x-should-retry").and_then(|v| v.to_str().ok()), Some("false"));
    assert_eq!(body["error"]["type"], "rate_limit_error");
    assert!(body["error"]["message"].as_str().unwrap().contains("in 5 hours; it resets at "), "{body}");
    // A key without a list is not held up by another key's use.
    assert_ne!(send(&app, ask("/v1/chat/completions", "fbx_plain")).await.0, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn a_line_for_some_models_refuses_those_and_lets_the_others_through() {
    let app = app(|cfg| cfg.named_clients.push(limited("opus", 1.0, "day", &["claude-opus-*"])));
    app.clients.seed_window_for_test("opus", "claude-opus-4-8", Utc::now().timestamp_millis(), (0, 2 * USD, 1));
    for path in ["/v1/chat/completions", "/v1/messages"] {
        let (status, _, body) = send(&app, ask_for(path, "fbx_opus", "claude-sonnet-5-5")).await;
        assert_ne!(status, StatusCode::TOO_MANY_REQUESTS, "{path}: {body}");
        let (status, headers, body) = send(&app, ask_for(path, "fbx_opus", "claude-opus-4-8")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{path}: {body}");
        assert_eq!(headers.get("x-should-retry").and_then(|v| v.to_str().ok()), Some("false"), "{path}");
        assert!(headers.get(header::RETRY_AFTER).is_none(), "{path}");
        let message = body["error"]["message"].as_str().unwrap();
        assert!(
            message.starts_with("this key used $2.00 of its $1.00 today on claude-opus-*; it resets at "),
            "{message}"
        );
        assert!(!body.to_string().contains("__fusebox"), "{path}: {body}");
    }
    let (_, _, body) = send(&app, ask_for("/v1/chat/completions", "fbx_opus", "claude-opus-4-8")).await;
    assert_eq!(body["error"]["type"], "usage_limit_reached");
    assert!(body["error"]["resets_at"].as_i64().unwrap() > Utc::now().timestamp());
}

#[tokio::test]
async fn a_place_under_max_parallel_is_held_until_the_answer_is_sent_whole() {
    let app = app(|cfg| {
        let one = NamedClient { id: "one".into(), label: "one".into(), key: "fbx_one".into(), ..Default::default() };
        cfg.named_clients.push(NamedClient { max_parallel: Some(1), ..one });
    });
    let one = app.cfg().named_clients.iter().find(|c| c.id == "one").cloned().unwrap();
    // A streamed answer still being read: its place stays taken.
    let streaming = hold(Response::new(Body::from("hello")), app.clients.enter(&one).unwrap());
    assert_eq!(app.clients.running("one"), 1);
    // Held, the answer is still sent with its length.
    assert_eq!(axum::body::HttpBody::size_hint(streaming.body()).exact(), Some(5));
    let (status, headers, body) = send(&app, ask("/v1/chat/completions", "fbx_one")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
    assert_eq!(headers.get(header::RETRY_AFTER).and_then(|v| v.to_str().ok()), Some("1"));
    assert!(headers.get("x-should-retry").is_none(), "a place frees within moments");
    assert_eq!(body["error"]["type"], "rate_limit_exceeded");
    assert!(body["error"]["message"].as_str().unwrap().contains("runs 1 request at once and it is busy"), "{body}");
    // Another key is not in its way.
    assert_ne!(send(&app, ask("/v1/chat/completions", "fbx_plain")).await.0, StatusCode::TOO_MANY_REQUESTS);

    assert_eq!(&to_bytes(streaming.into_body(), 1 << 20).await.unwrap()[..], b"hello");
    assert_eq!(app.clients.running("one"), 0);
    // A request that was let in gives its place back when it ends, however it ends.
    for _ in 0..3 {
        assert_ne!(send(&app, ask("/v1/chat/completions", "fbx_one")).await.0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(app.clients.running("one"), 0);
    }
}
