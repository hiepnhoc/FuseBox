use std::sync::Arc;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use chrono::{Duration, Utc};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::*;
use crate::config::{Config as AppConfig, KeyEntry, NamedClient};
use crate::state::RequestLog;

const MODEL: &str = "gpt-6.1-sol";
/// Everything no answer may contain.
const SECRETS: &[&str] = &["sk-secret-a", "sk-secret-b", "fbx_desktop_key", "fbx_laptop_key", "shared-key", "mgmt_key"];

/// Two Codex accounts, `a` and `b`; two named clients, of which `desktop` may see
/// accounts; one shared key; the endpoint on.
fn app_with(change: impl FnOnce(&mut AppConfig)) -> Arc<App> {
    // Under a file, where no system can make a folder: nothing a run saves is read by the next.
    let nowhere = std::env::current_exe().unwrap().join("nonexistent");
    let account = |name: &str| KeyEntry {
        api_key: format!("sk-secret-{name}"),
        base_url: Some("http://127.0.0.1:9/v1".into()),
        label: Some(name.into()),
        ..Default::default()
    };
    let client = |id: &str| NamedClient {
        id: id.into(),
        label: format!("The {id}"),
        key: format!("fbx_{id}_key"),
        ..Default::default()
    };
    let mut cfg = AppConfig {
        auth_dir: nowhere.to_string_lossy().into(),
        api_keys: vec!["shared-key".into()],
        named_clients: vec![client("desktop"), client("laptop")],
        management_key: "mgmt_key".into(),
        codex_api_key: vec![account("a"), account("b")],
        mcp: Config { enabled: true, account_details: vec!["desktop".into()] },
        ..Default::default()
    };
    change(&mut cfg);
    App::new(cfg, nowhere.join("config.yaml"))
}

fn app() -> Arc<App> {
    app_with(|_| {})
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
    text: String,
}

impl Answer {
    fn code(&self) -> i64 {
        self.body["error"]["code"].as_i64().unwrap_or_default()
    }
}

async fn post(app: &Arc<App>, key: Option<&str>, headers: &[(&str, String)], body: impl Into<Body>) -> Answer {
    let mut request =
        Request::post("/mcp").header(header::CONTENT_TYPE, "application/json").header(header::HOST, "hibox.test");
    if let Some(key) = key {
        request = request.header(header::AUTHORIZATION, format!("Bearer {key}"));
    }
    for (name, value) in headers {
        request = request.header(*name, value);
    }
    let response = crate::server::router(app.clone()).oneshot(request.body(body.into()).unwrap()).await.unwrap();
    let (parts, body) = response.into_parts();
    let text = String::from_utf8_lossy(&axum::body::to_bytes(body, usize::MAX).await.unwrap()).into_owned();
    Answer {
        status: parts.status,
        headers: parts.headers,
        body: serde_json::from_str(&text).unwrap_or(Value::Null),
        text,
    }
}

/// A request as a client of the earlier revisions sends it after `initialize`.
async fn legacy(app: &Arc<App>, key: &str, method: &str, params: Value) -> Answer {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    post(app, Some(key), &[], body.to_string()).await
}

/// A request of the stateless revision: its version in `_meta`, mirrored in headers.
async fn modern(app: &Arc<App>, key: &str, method: &str, mut params: Value) -> Answer {
    params["_meta"] = json!({
        VERSION_KEY: "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "test", "version": "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
    });
    let mut headers = vec![("mcp-protocol-version", "2026-07-28".to_string()), ("mcp-method", method.to_string())];
    if let Some(name) = params["name"].as_str() {
        headers.push(("mcp-name", name.to_string()));
    }
    let body = json!({ "jsonrpc": "2.0", "id": "m-1", "method": method, "params": params });
    post(app, Some(key), &headers, body.to_string()).await
}

/// A tool's result, called as `key`.
async fn tool(app: &Arc<App>, key: &str, name: &str, arguments: Value) -> Value {
    let answer = legacy(app, key, "tools/call", json!({ "name": name, "arguments": arguments })).await;
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.text);
    assert!(answer.body["error"].is_null(), "{}", answer.text);
    answer.body["result"].clone()
}

fn account(app: &App, label: &str) -> Arc<crate::accounts::Account> {
    app.pool.all().into_iter().find(|a| a.label == label).unwrap()
}

fn held(app: &App, label: &str) {
    account(app, label).hold_for_google(crate::antigravity::Hold {
        kind: crate::antigravity::HoldKind::Verify,
        message: "Verify your account to continue.".into(),
        link: Some("https://accounts.google.com/verify".into()),
        link_text: None,
        since: Utc::now(),
        error_id: None,
    });
}

fn logged(key: Option<&str>, status: u16, error: Option<&str>) -> RequestLog {
    RequestLog {
        id: 0,
        ts: Utc::now(),
        client: "responses",
        client_app: None,
        source: None,
        key: key.map(String::from),
        key_label: None,
        provider: "codex".into(),
        model: MODEL.into(),
        account: "a".into(),
        account_id: "account".into(),
        session_id: None,
        session_source: None,
        routing_strategy: crate::config::Routing::RoundRobin,
        routing_reason: None,
        routing_warning: None,
        routing_attempts: vec![],
        cache_policy: None,
        cache_diagnostics: None,
        control_downgrades: Vec::new(),
        status,
        latency_ms: 0,
        ttft_ms: None,
        proxy_ms: None,
        speed: "standard",
        stream_ms: None,
        input_tokens: 10,
        output_tokens: 2,
        cache_tokens: 0,
        credits: None,
        usage_completeness: "complete",
        failure_kind: None,
        stream: true,
        transport: "http",
        attempts: 1,
        chunks: 0,
        error: error.map(String::from),
        client_version: None,
        unavailable: None,
    }
}

fn has_null(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Object(map) => map.values().any(has_null),
        Value::Array(list) => list.iter().any(has_null),
        _ => false,
    }
}

#[tokio::test]
async fn the_endpoint_is_off_until_the_config_turns_it_on() {
    let off = app_with(|cfg| cfg.mcp.enabled = false);
    let answer = legacy(&off, "fbx_desktop_key", "tools/list", json!({})).await;
    assert_eq!(answer.status, StatusCode::NOT_FOUND, "{}", answer.text);
    assert!(answer.text.contains("mcp"), "{}", answer.text);

    let on = app();
    assert_eq!(legacy(&on, "fbx_desktop_key", "tools/list", json!({})).await.status, StatusCode::OK);
    // No stream to open, no session to end.
    for method in ["GET", "DELETE"] {
        let request =
            Request::builder().method(method).uri("/mcp").header(header::AUTHORIZATION, "Bearer fbx_desktop_key");
        let response = crate::server::router(on.clone()).oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED, "{method}");
    }

    // The setting is left out of a config that never turned it on, and read when there.
    assert!(serde_json::to_value(AppConfig::default()).unwrap().get("mcp").is_none());
    let read: AppConfig =
        serde_json::from_value(json!({ "mcp": { "enabled": true, "account-details": ["desktop"] } })).unwrap();
    assert_eq!(read.mcp, Config { enabled: true, account_details: vec!["desktop".into()] });
}

#[tokio::test]
async fn a_key_in_the_url_never_signs_in() {
    let app = app();
    assert!(app.cfg().allow_query_key, "even where the proxy itself still takes one");
    let request = Request::post("/mcp?key=fbx_desktop_key")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "hibox.test")
        .body(Body::from(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string()))
        .unwrap();
    let response = crate::server::router(app.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_client_key_signs_in_and_no_other_key_does() {
    let app = app_with(|cfg| cfg.named_clients[1].expires = Some(Utc::now().date_naive() - Duration::days(2)));
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string();
    let gateway = format!("{}fbx_desktop_key", crate::server::GATEWAY_KEY_PREFIX);
    for key in ["fbx_desktop_key", "shared-key", gateway.as_str()] {
        assert_eq!(post(&app, Some(key), &[], body.clone()).await.status, StatusCode::OK, "{key}");
    }
    // A collector's key only ingests; the management key changes settings and accounts,
    // and has no place in an agent's configuration.
    for key in [None, Some("wrong"), Some("fbxc_collector"), Some("mgmt_key"), Some("fbx_laptop_key")] {
        let answer = post(&app, key, &[], body.clone()).await;
        assert_eq!(answer.status, StatusCode::UNAUTHORIZED, "{key:?}: {}", answer.text);
        assert_eq!(answer.headers[header::WWW_AUTHENTICATE], "Bearer", "{key:?}");
        assert!(answer.body["id"].is_null() && answer.body["error"]["message"].is_string(), "{}", answer.text);
    }
}

#[tokio::test]
async fn a_web_page_on_another_site_is_refused() {
    let app = app();
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string();
    let from = async |origin: &str| {
        post(&app, Some("fbx_desktop_key"), &[("origin", origin.to_string())], body.clone()).await.status
    };
    assert_eq!(from("https://evil.example").await, StatusCode::FORBIDDEN);
    assert_eq!(from("null").await, StatusCode::FORBIDDEN);
    // HiBox's own pages name the host the request was sent to.
    assert_eq!(from("https://hibox.test").await, StatusCode::OK);
    assert_eq!(from("http://HiBox.test:8317").await, StatusCode::OK);
}

#[tokio::test]
async fn messages_that_are_not_json_rpc_requests() {
    let app = app();
    let send = async |body: String| post(&app, Some("fbx_desktop_key"), &[], body).await;

    let answer = send("{not json".into()).await;
    assert_eq!((answer.status, answer.code()), (StatusCode::BAD_REQUEST, PARSE_ERROR), "{}", answer.text);
    assert!(answer.body["id"].is_null());
    for body in [
        json!([{ "jsonrpc": "2.0", "id": 1, "method": "ping" }]),
        json!({ "id": 1, "method": "ping" }),
        json!({ "jsonrpc": "1.0", "id": 1, "method": "ping" }),
        json!({ "jsonrpc": "2.0", "id": 1 }),
        json!({ "jsonrpc": "2.0", "id": null, "method": "ping" }),
        json!({ "jsonrpc": "2.0", "id": {}, "method": "ping" }),
    ] {
        let answer = send(body.to_string()).await;
        assert_eq!(
            (answer.status, answer.code()),
            (StatusCode::BAD_REQUEST, INVALID_REQUEST),
            "{body}: {}",
            answer.text
        );
    }
    let answer = send(json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": [1] }).to_string()).await;
    assert_eq!((answer.code(), &answer.body["id"]), (INVALID_PARAMS, &json!(7)), "{}", answer.text);

    // A notification, and a response there is nothing to match with, are taken and not answered.
    for body in [
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "method": "notifications/whatever", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 1, "result": {} }),
    ] {
        let answer = send(body.to_string()).await;
        assert_eq!((answer.status, answer.text.as_str()), (StatusCode::ACCEPTED, ""), "{body}");
    }

    let large = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping", "params": { "pad": "x".repeat(MAX_BODY) } });
    assert_eq!(send(large.to_string()).await.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn the_stateless_revision_carries_its_version_on_every_request() {
    let app = app();
    let key = "fbx_laptop_key";
    let answer = modern(&app, key, "server/discover", json!({})).await;
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.text);
    let result = &answer.body["result"];
    assert_eq!(answer.body["id"], "m-1");
    assert_eq!(result["resultType"], "complete");
    assert_eq!(result["supportedVersions"], json!(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]));
    assert!(result["capabilities"]["tools"].is_object());
    assert_eq!(result["_meta"][SERVER_INFO_KEY]["name"], "hibox");
    assert_eq!(result["_meta"][SERVER_INFO_KEY]["version"], env!("CARGO_PKG_VERSION"));

    let list = modern(&app, key, "tools/list", json!({})).await;
    assert_eq!(list.body["result"]["resultType"], "complete", "{}", list.text);
    let called = modern(&app, key, "tools/call", json!({ "name": "hibox_status" })).await;
    assert_eq!(called.body["result"]["resultType"], "complete", "{}", called.text);
    assert_eq!(called.body["result"]["isError"], false);

    // The headers mirror the body, and a request where they disagree is refused.
    let meta = |version: &str| json!({ "_meta": { VERSION_KEY: version }, "name": "hibox_status" });
    let request = |method: &str, params: Value| {
        json!({ "jsonrpc": "2.0", "id": 2, "method": method, "params": params }).to_string()
    };
    let h = |name: &'static str, value: &str| (name, value.to_string());
    type Case = (&'static str, Vec<(&'static str, String)>, String, StatusCode, i64);
    let cases: Vec<Case> = vec![
        (
            "no version header",
            vec![h("mcp-method", "tools/list")],
            request("tools/list", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "another version in the header",
            vec![h("mcp-protocol-version", "2025-11-25"), h("mcp-method", "tools/list")],
            request("tools/list", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "the version only in the header",
            vec![h("mcp-protocol-version", "2026-07-28"), h("mcp-method", "tools/list")],
            request("tools/list", json!({})),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "no method header",
            vec![h("mcp-protocol-version", "2026-07-28")],
            request("tools/list", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "another method in the header",
            vec![h("mcp-protocol-version", "2026-07-28"), h("mcp-method", "tools/call")],
            request("tools/list", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "a tool call without the tool's name in a header",
            vec![h("mcp-protocol-version", "2026-07-28"), h("mcp-method", "tools/call")],
            request("tools/call", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "another tool in the header",
            vec![h("mcp-protocol-version", "2026-07-28"), h("mcp-method", "tools/call"), h("mcp-name", "hibox_models")],
            request("tools/call", meta("2026-07-28")),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
        (
            "a version not served",
            vec![h("mcp-protocol-version", "2030-01-01"), h("mcp-method", "tools/list")],
            request("tools/list", meta("2030-01-01")),
            StatusCode::BAD_REQUEST,
            UNSUPPORTED_VERSION,
        ),
        (
            "a method this revision does not have",
            vec![h("mcp-protocol-version", "2026-07-28"), h("mcp-method", "ping")],
            request("ping", meta("2026-07-28")),
            StatusCode::NOT_FOUND,
            METHOD_NOT_FOUND,
        ),
        (
            "discovery with no version at all",
            vec![],
            request("server/discover", json!({})),
            StatusCode::BAD_REQUEST,
            HEADER_MISMATCH,
        ),
    ];
    for (what, headers, body, status, code) in cases {
        let answer = post(&app, Some(key), &headers, body).await;
        assert_eq!((answer.status, answer.code()), (status, code), "{what}: {}", answer.text);
        assert_eq!(answer.body["id"], 2, "{what}");
    }
    let refused = post(
        &app,
        Some(key),
        &[h("mcp-protocol-version", "2030-01-01"), h("mcp-method", "tools/list")],
        request("tools/list", meta("2030-01-01")),
    )
    .await;
    assert_eq!(refused.body["error"]["data"]["requested"], "2030-01-01");
    assert_eq!(refused.body["error"]["data"]["supported"][0], "2026-07-28");

    // A name that would not travel as plain ASCII comes in Base64.
    let encoded = post(
        &app,
        Some(key),
        &[
            h("mcp-protocol-version", "2026-07-28"),
            h("mcp-method", "tools/call"),
            h("mcp-name", "=?base64?aGlib3hfc3RhdHVz?="),
        ],
        request("tools/call", meta("2026-07-28")),
    )
    .await;
    assert_eq!(encoded.status, StatusCode::OK, "{}", encoded.text);
    assert_eq!(encoded.body["result"]["structuredContent"]["status"], "ready");
}

#[tokio::test]
async fn the_earlier_revisions_open_with_initialize() {
    let app = app();
    let key = "fbx_laptop_key";
    for (asked, settled) in [("2025-06-18", "2025-06-18"), ("2025-03-26", "2025-03-26"), ("2024-01-01", "2025-11-25")] {
        let params =
            json!({ "protocolVersion": asked, "capabilities": {}, "clientInfo": { "name": "test", "version": "1" } });
        let answer = legacy(&app, key, "initialize", params).await;
        assert_eq!(answer.status, StatusCode::OK, "{}", answer.text);
        let result = &answer.body["result"];
        assert_eq!(result["protocolVersion"], settled, "asked {asked}");
        assert!(result["capabilities"]["tools"].is_object());
        assert_eq!(result["serverInfo"]["name"], "hibox");
        assert!(result["resultType"].is_null(), "that field came with the stateless revision");
        assert!(!answer.headers.contains_key("mcp-session-id"), "no tool needs a session");
    }
    // A client of the stateless revision that still sends `initialize` gets the handshake too.
    let both = post(
        &app,
        Some(key),
        &[("mcp-protocol-version", "2025-11-25".to_string())],
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-11-25" } })
            .to_string(),
    )
    .await;
    assert_eq!(both.body["result"]["protocolVersion"], "2025-11-25", "{}", both.text);

    assert_eq!(legacy(&app, key, "ping", json!({})).await.body["result"], json!({}));
    let list = legacy(&app, key, "tools/list", json!({})).await;
    assert!(list.body["result"]["tools"].is_array() && list.body["result"]["resultType"].is_null(), "{}", list.text);
    // After the handshake a client names the revision it settled on.
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string();
    let named = post(&app, Some(key), &[("mcp-protocol-version", "2025-06-18".to_string())], body.clone()).await;
    assert_eq!(named.status, StatusCode::OK, "{}", named.text);
    let unknown = post(&app, Some(key), &[("mcp-protocol-version", "1999-01-01".to_string())], body).await;
    assert_eq!((unknown.status, unknown.code()), (StatusCode::BAD_REQUEST, HEADER_MISMATCH), "{}", unknown.text);

    let missing = legacy(&app, key, "resources/list", json!({})).await;
    assert_eq!((missing.status, missing.code()), (StatusCode::OK, METHOD_NOT_FOUND), "{}", missing.text);
}

#[tokio::test]
async fn a_key_is_offered_the_tools_of_its_level() {
    let app = app();
    let names = async |app: &Arc<App>, key: &str| -> Vec<String> {
        let answer = legacy(app, key, "tools/list", json!({})).await;
        answer.body["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect()
    };
    let pool = ["hibox_status", "hibox_models", "hibox_my_usage"];
    let every = ["hibox_status", "hibox_models", "hibox_my_usage", "hibox_accounts", "hibox_problems"];
    assert_eq!(names(&app, "fbx_laptop_key").await, pool);
    assert_eq!(names(&app, "shared-key").await, pool);
    assert_eq!(names(&app, "fbx_desktop_key").await, every);
    let everyone = app_with(|cfg| cfg.mcp.account_details = vec!["*".into()]);
    assert_eq!(names(&everyone, "shared-key").await, every);

    // Every tool only reads, and says what it takes and gives.
    let tools = legacy(&app, "fbx_desktop_key", "tools/list", json!({})).await.body["result"]["tools"].clone();
    for tool in tools.as_array().unwrap() {
        assert_eq!(tool["inputSchema"]["type"], "object", "{tool}");
        assert_eq!(tool["outputSchema"]["type"], "object", "{tool}");
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{tool}");
        assert!(tool["description"].as_str().unwrap().len() > 40, "{tool}");
    }

    // What a key is not offered it cannot call either.
    for (key, name) in
        [("fbx_laptop_key", "hibox_accounts"), ("shared-key", "hibox_problems"), ("fbx_desktop_key", "hibox_restart")]
    {
        let answer = legacy(&app, key, "tools/call", json!({ "name": name })).await;
        assert_eq!(answer.code(), INVALID_PARAMS, "{key} {name}: {}", answer.text);
        assert!(answer.body["error"]["message"].as_str().unwrap().starts_with("Unknown tool"), "{}", answer.text);
    }
    let answer =
        legacy(&app, "fbx_desktop_key", "tools/call", json!({ "name": "hibox_status", "arguments": [1] })).await;
    assert_eq!(answer.code(), INVALID_PARAMS, "{}", answer.text);
    assert_eq!(legacy(&app, "fbx_desktop_key", "tools/call", json!({})).await.code(), INVALID_PARAMS);
}

#[tokio::test]
async fn status_and_models_follow_the_accounts() {
    let app = app_with(|cfg| {
        cfg.named_clients[1].models = vec!["gpt-6.1-*".into()];
        cfg.model_groups
            .insert("smart".into(), crate::config::ModelGroup { models: vec![MODEL.into()], balance: false });
    });
    let key = "fbx_desktop_key";
    let status = tool(&app, key, "hibox_status", json!({})).await;
    assert_eq!(status["isError"], false);
    let data = &status["structuredContent"];
    assert_eq!(data["status"], "ready");
    assert_eq!(data["accounts"], json!({ "total": 2, "ready": 2, "cooling": 0, "held": 0, "disabled": 0 }));
    // The text is the same JSON, for clients that show only text.
    assert_eq!(&serde_json::from_str::<Value>(status["content"][0]["text"].as_str().unwrap()).unwrap(), data);

    let one = async |app: &Arc<App>, model: &str| {
        let result = tool(app, key, "hibox_models", json!({ "model": model })).await;
        assert_eq!(result["isError"], false, "{result}");
        result["structuredContent"]["models"][0].clone()
    };
    let model = one(&app, MODEL).await;
    assert_eq!((&model["id"], &model["provider"]), (&json!(MODEL), &json!("codex")));
    assert_eq!((&model["available"], &model["accounts"], &model["ready"]), (&json!(true), &json!(2), &json!(2)));
    assert!(model.get("why").is_none() && model.get("back_at").is_none(), "{model}");
    // A reasoning suffix names the same model; a group stands as its members do.
    assert_eq!(one(&app, &format!("{MODEL}(high)")).await["id"], MODEL);
    assert_eq!(one(&app, "smart").await["accounts"], 2);

    account(&app, "a").state.lock().disabled = true;
    let model = one(&app, MODEL).await;
    assert_eq!((&model["available"], &model["ready"]), (&json!(true), &json!(1)));
    account(&app, "b").rate_limit(MODEL, Utc::now() + Duration::seconds(120), "429: slow down");
    let model = one(&app, MODEL).await;
    assert_eq!((&model["available"], &model["accounts"], &model["ready"]), (&json!(false), &json!(2), &json!(0)));
    assert!(model["why"].as_str().unwrap().contains("paused"), "{model}");
    assert!(chrono::DateTime::parse_from_rfc3339(model["back_at"].as_str().unwrap()).unwrap() > Utc::now());
    assert_eq!(one(&app, "smart").await["available"], false);
    // `b` still serves its other models, so the pool as a whole is not down.
    let status = tool(&app, key, "hibox_status", json!({})).await["structuredContent"].clone();
    assert_eq!(
        (&status["status"], &status["accounts"]["cooling"], &status["accounts"]["disabled"]),
        (&json!("ready"), &json!(1), &json!(1))
    );

    let fresh = app_with(|_| {});
    held(&fresh, "a");
    account(&fresh, "b").state.lock().disabled = true;
    let model = one(&fresh, MODEL).await;
    assert!(model["why"].as_str().unwrap().contains("wait on the owner"), "{model}");

    // The whole list is the one /v1/models gives this key.
    let all = tool(&app, key, "hibox_models", json!({})).await["structuredContent"].clone();
    assert_eq!(all["total"], crate::server::listed_models(&app).len());
    assert!(all["models"].as_array().unwrap().iter().any(|m| m["id"] == "smart"));
    let allowed = tool(&app, "fbx_laptop_key", "hibox_models", json!({})).await["structuredContent"].clone();
    let ids: Vec<&str> = allowed["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert!(!ids.is_empty() && ids.iter().all(|id| id.starts_with("gpt-6.1-")), "{ids:?}");

    // What the model can put right is an answer it reads, not a protocol error.
    for arguments in [json!({ "model": "no-such-model" }), json!({ "model": 7 }), json!({ "model": "  " })] {
        let result = tool(&app, key, "hibox_models", arguments.clone()).await;
        assert_eq!(result["isError"], true, "{arguments}: {result}");
        assert!(result.get("structuredContent").is_none(), "{result}");
    }
    let outside = tool(&app, "fbx_laptop_key", "hibox_models", json!({ "model": "smart" })).await;
    assert_eq!(outside["isError"], true, "a model outside the key's list: {outside}");
}

#[tokio::test]
async fn a_key_sees_its_own_requests_and_no_other_keys() {
    let app = app_with(|cfg| cfg.named_clients[0].tokens_per_day = Some(5_000_000));
    for (key, status, error) in [
        (Some("desktop"), 200, None),
        (Some("desktop"), 503, Some("Our servers are currently overloaded")),
        (Some("desktop"), 499, None),
        (Some("laptop"), 429, Some("the laptop's own trouble")),
    ] {
        app.stats.record(&logged(key, status, error));
    }
    let mine = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await;
    let data = &mine["structuredContent"];
    assert_eq!(data["client"], "The desktop");
    assert_eq!(data["limits"], json!({ "tokens_per_day": 5_000_000 }), "limits that are not set are left out");
    assert!(data["tokens_today"].is_u64() && data["usd_month"].is_number(), "{data}");
    let recent = &data["recent"];
    assert_eq!(
        (&recent["requests"], &recent["ok"], &recent["failed"], &recent["cancelled"]),
        (&json!(3), &json!(1), &json!(1), &json!(1))
    );
    assert_eq!(data["last_errors"].as_array().unwrap().len(), 1);
    assert_eq!(data["last_errors"][0]["status"], 503);
    assert_eq!(data["last_errors"][0]["error"], "Our servers are currently overloaded");
    assert!(!mine.to_string().contains("laptop"), "{mine}");

    // A shared key is one client among several behind it: its requests are found by its
    // hash, and tokens and spend are not counted apart.
    app.stats.record(&logged(Some(&crate::affinity::scope_for_key(Some("shared-key"))), 200, None));
    let shared = tool(&app, "shared-key", "hibox_my_usage", json!({})).await["structuredContent"].clone();
    assert_eq!(shared["recent"]["requests"], 1);
    assert!(shared["note"].is_string() && shared.get("tokens_today").is_none(), "{shared}");
}

#[tokio::test]
async fn a_key_sees_how_much_of_its_input_came_from_the_cache() {
    let app = app();
    let silent = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await;
    assert!(silent["structuredContent"]["recent"].get("cache").is_none(), "no request, no share: {silent}");
    for (key, provider, model, input, read) in [
        ("desktop", "codex", MODEL, 100, 900),
        ("desktop", "codex", MODEL, 1000, 0),
        ("desktop", "kiro", "claude-sonnet-5-6", 50_000, 0),
        ("laptop", "codex", "laptop-only-model", 0, 5000),
    ] {
        let mut log = logged(Some(key), 200, None);
        (log.provider, log.model) = (provider.into(), model.into());
        (log.input_tokens, log.cache_tokens) = (input, read);
        app.stats.record(&log);
    }
    let mine = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await["structuredContent"].clone();
    assert_eq!(
        mine["recent"]["cache"],
        json!({ "percent": 45, "input_tokens": 2000, "from_cache": 900, "models": [
            { "model": MODEL, "provider": "codex", "percent": 45, "input_tokens": 2000, "from_cache": 900 },
        ] }),
        "Kiro does not say, and the laptop's requests are its own"
    );
    assert_eq!(mine["recent"]["requests"], 3);
}

#[tokio::test]
async fn a_key_reads_each_line_of_its_limits_with_what_is_used() {
    let app = app_with(|cfg| {
        let laptop = cfg.named_clients.iter_mut().find(|c| c.id == "laptop").unwrap();
        let line = |usd: f64, every: &str| crate::policy::limits::Limit {
            usd: Some(usd),
            tokens: None,
            requests: None,
            every: every.parse().unwrap(),
            models: Vec::new(),
        };
        laptop.limits = Some(vec![line(2.0, "5h"), line(20.0, "week")]);
        laptop.max_parallel = Some(2);
    });
    app.clients.seed_window_for_test("laptop", "gpt-6-astra", Utc::now().timestamp_millis(), (0, 500_000_000, 1));
    let data = tool(&app, "fbx_laptop_key", "hibox_my_usage", json!({})).await["structuredContent"].clone();
    assert_eq!(data["limits"], json!({ "max_parallel": 2 }));
    let windows = data["windows"].as_array().unwrap();
    assert_eq!(windows.len(), 2, "{data}");
    let first = &windows[0];
    assert_eq!(
        (&first["unit"], &first["every"], &first["limit"], &first["used"], &first["percent"], &first["reached"]),
        (&json!("usd"), &json!("5h"), &json!(2.0), &json!(0.5), &json!(25), &json!(false))
    );
    assert!(first["resets_at"].is_string() && windows[1]["resets_at"].is_string(), "{data}");
    assert_eq!((&windows[1]["every"], &windows[1]["limit"]), (&json!("week"), &json!(20.0)));
    // A key without a list has none to read, and another key's use is not in it.
    let other = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await["structuredContent"].clone();
    assert_eq!(other["windows"], json!([]));
}

#[tokio::test]
async fn accounts_and_problems_are_named_for_clients_listed_for_them() {
    let app = app();
    let key = "fbx_desktop_key";
    let listed = async |arguments: Value| tool(&app, key, "hibox_accounts", arguments).await;
    let all = listed(json!({})).await["structuredContent"]["accounts"].clone();
    let names: Vec<&str> = all.as_array().unwrap().iter().map(|a| a["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["a", "b"]);
    for account in all.as_array().unwrap() {
        assert_eq!(
            (&account["provider"], &account["state"], &account["sign_in"]),
            (&json!("codex"), &json!("ready"), &json!("api-key"))
        );
        assert!(account["models"].as_u64().unwrap() > 0 && account.get("error").is_none(), "{account}");
    }
    assert!(
        tool(&app, key, "hibox_problems", json!({})).await["structuredContent"]["problems"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    held(&app, "a");
    account(&app, "b").rate_limit(MODEL, Utc::now() + Duration::seconds(120), "429: slow down");
    let all = listed(json!({ "provider": "Codex" })).await["structuredContent"]["accounts"].clone();
    assert_eq!(all[0]["state"], "waiting_on_owner", "{all}");
    assert_eq!(all[0]["hold"]["kind"], "verify");
    assert_eq!(all[0]["hold"]["link"], "https://accounts.google.com/verify");
    assert!(all[0]["error"].as_str().unwrap().contains("verify"), "{all}");
    assert_eq!(all[1]["state"], "partly_paused", "{all}");
    assert_eq!(all[1]["paused"][MODEL]["why"], "rate_limit");
    account(&app, "b").state.lock().disabled = true;
    assert_eq!(listed(json!({})).await["structuredContent"]["accounts"][1]["state"], "off");

    // The held account is something for the owner, with the page to go to.
    let problems = tool(&app, key, "hibox_problems", json!({})).await["structuredContent"]["problems"].clone();
    let problem =
        problems.as_array().unwrap().iter().find(|p| p["account"] == "a").unwrap_or_else(|| panic!("{problems}"));
    assert!(problem["title"].is_string() && problem["level"].is_string() && problem["kind"].is_string(), "{problem}");
    assert!(problem.to_string().contains("accounts.google.com/verify"), "{problem}");

    let none = listed(json!({ "provider": "claude" })).await;
    assert_eq!(none["isError"], true);
    assert!(none["content"][0]["text"].as_str().unwrap().contains("codex"), "it names the providers there are: {none}");
    assert_eq!(listed(json!({ "provider": 1 })).await["isError"], true);
}

#[tokio::test]
async fn no_answer_carries_a_key_or_a_token_and_each_fits_its_schema() {
    let app = app();
    held(&app, "a");
    account(&app, "b").state.lock().set_error("401: token sk-live refused");
    app.stats.record(&logged(Some("desktop"), 500, Some("upstream failed")));
    let key = "fbx_desktop_key";
    let tools = legacy(&app, key, "tools/list", json!({})).await;
    let mut answers = vec![tools.text.clone(), modern(&app, key, "server/discover", json!({})).await.text];
    for definition in tools.body["result"]["tools"].as_array().unwrap() {
        let name = definition["name"].as_str().unwrap();
        let answer = legacy(&app, key, "tools/call", json!({ "name": name, "arguments": {} })).await;
        let data = &answer.body["result"]["structuredContent"];
        assert!(data.is_object(), "{name}: {}", answer.text);
        // A field is there with the type its schema gives it, or not there.
        assert!(!has_null(data), "{name}: {data}");
        for required in definition["outputSchema"]["required"].as_array().unwrap() {
            assert!(data.get(required.as_str().unwrap()).is_some(), "{name} lacks {required}: {data}");
        }
        answers.push(answer.text);
    }
    assert_eq!(answers.len(), 7);
    for answer in &answers {
        for secret in SECRETS {
            assert!(!answer.contains(secret), "{secret} in {answer}");
        }
        assert!(!answer.contains("nonexistent"), "a path in {answer}");
    }
}

#[tokio::test]
async fn a_key_gets_a_hundred_and_twenty_calls_a_minute() {
    let calls = Calls::default();
    let minute = 1_000 * 60;
    for _ in 0..CALLS_PER_MINUTE {
        assert_eq!(calls.take("desktop", minute + 20), Ok(()));
    }
    assert_eq!(calls.take("desktop", minute + 20), Err(40), "back when the minute turns");
    assert_eq!(calls.take("laptop", minute + 20), Ok(()), "each key has its own");
    assert_eq!(calls.take("desktop", minute + 60), Ok(()));

    let app = app();
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();
    let after_a_full_minute = async || {
        for _ in 0..CALLS_PER_MINUTE {
            let _ = app.mcp_calls.take("laptop", Utc::now().timestamp());
        }
        post(&app, Some("fbx_laptop_key"), &[], body.clone()).await
    };
    let mut answer = after_a_full_minute().await;
    if answer.status == StatusCode::OK {
        // The minute turned between the calls and the request.
        answer = after_a_full_minute().await;
    }
    assert_eq!(answer.status, StatusCode::TOO_MANY_REQUESTS, "{}", answer.text);
    assert!(answer.headers[header::RETRY_AFTER].to_str().unwrap().parse::<u64>().unwrap() <= 60);
    assert_eq!(post(&app, Some("fbx_desktop_key"), &[], body).await.status, StatusCode::OK);
}

#[tokio::test]
async fn the_status_endpoint_answers_as_before() {
    let app = app();
    let get = async |path: &str| {
        let request = Request::get(path).header(header::AUTHORIZATION, "Bearer fbx_laptop_key");
        let response = crate::server::router(app.clone()).oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        String::from_utf8_lossy(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).into_owned()
    };
    let json: Value = serde_json::from_str(&get("/v1/fusebox/status").await).unwrap();
    assert_eq!(json["accounts"]["total"], 2);
    assert_eq!(json, crate::server::pool_status(&app));
    let line = get("/v1/fusebox/status?format=line").await;
    assert!(line.ends_with("2/2 accounts ready\n"), "{line:?}");
}

#[tokio::test]
async fn a_key_sees_how_fast_it_was_answered_and_what_part_was_hibox() {
    let app = app();
    let none = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await;
    assert!(none["structuredContent"]["recent"].get("speed").is_none(), "no answer, no speed: {none}");
    for (key, status, first, whole, hibox) in [
        ("desktop", 200, Some(900), 2000, Some(12)),
        ("desktop", 200, Some(1100), 4000, Some(30)),
        ("desktop", 503, Some(1), 1, Some(1)),
        ("laptop", 200, Some(60_000), 90_000, Some(5000)),
    ] {
        let mut log = logged(Some(key), status, None);
        (log.ttft_ms, log.latency_ms, log.proxy_ms) = (first, whole, hibox);
        app.stats.record(&log);
    }
    let mine = tool(&app, "fbx_desktop_key", "hibox_my_usage", json!({})).await["structuredContent"].clone();
    let times = json!({
        "requests": 2, "first_word_ms": { "p50": 900, "p95": 1100 }, "whole_ms": { "p50": 2000, "p95": 4000 },
        "proxy_ms": { "p50": 12, "p95": 30 },
    });
    let mut model = times.clone();
    (model["model"], model["provider"]) = (MODEL.into(), "codex".into());
    let mut wanted = times;
    wanted["models"] = json!([model]);
    assert_eq!(mine["recent"]["speed"], wanted, "the failure and the laptop's are not in it");
}
