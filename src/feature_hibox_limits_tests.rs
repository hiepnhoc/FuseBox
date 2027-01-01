//! HiBox: a client's `limits` list from a real request to its refusal, through the
//! proxy, the usage database and the refresh, with the mock provider answering.

use super::*;
use crate::policy::limits::{Limit, Unit};

fn line(usd: Option<f64>, requests: Option<u64>, every: &str, models: &[&str]) -> Limit {
    Limit {
        usd,
        tokens: None,
        requests,
        every: every.parse().unwrap(),
        models: models.iter().map(|m| m.to_string()).collect(),
    }
}

fn named(id: &str, limits: Option<Vec<Limit>>) -> NamedClient {
    NamedClient { id: id.into(), label: id.into(), key: format!("fbx_{id}"), limits, ..Default::default() }
}

#[tokio::test]
async fn a_limits_list_counts_answered_requests_and_refuses_the_one_over() {
    let s = setup(|cfg, _| {
        cfg.usage.database = Some(format!("{}/usage.sqlite3", cfg.auth_dir));
        cfg.named_clients = vec![
            named("paced", Some(vec![line(None, Some(2), "5h", &[]), line(Some(50.0), None, "week", &[])])),
            named("astra", Some(vec![line(None, Some(1), "day", &["gpt-6-astra"])])),
            named("free", None),
        ];
    })
    .await;
    let used = |id: &str| {
        let cfg = s.app.cfg();
        let client = cfg.named_clients.iter().find(|c| c.id == id).unwrap();
        s.app.clients.windows(client).iter().map(|w| (w.unit, w.used, w.reached)).collect::<Vec<_>>()
    };
    // Until the use is read, nobody can say a key is under its limits. A key without
    // limits is not held up.
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 503);
    assert_eq!(ask(&s, "fbx_free", "gpt-6-astra", &[]).await.0, 200);
    crate::policy::refresh(&s.app).await;

    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    // The second answer spent the limit: the third is refused at once, with no refresh
    // in between, and never reaches the provider.
    let asked = s.mock.calls.lock().len();
    let (status, body) = ask(&s, "fbx_paced", "gpt-6-astra", &[]).await;
    assert_eq!(status, 429, "{body}");
    assert_eq!(s.mock.calls.lock().len(), asked);
    let paced = used("paced");
    assert_eq!((paced[0].0, paced[0].1, paced[0].2), (Unit::Requests, 2.0, true));
    assert!(paced[1].0 == Unit::Usd && paced[1].1 > 0.0 && !paced[1].2, "{paced:?}");

    // Once written and read back, the count is the same, however often it is read.
    s.app.usage.as_ref().unwrap().flush().await.unwrap();
    for _ in 0..3 {
        crate::policy::refresh(&s.app).await;
        assert_eq!(used("paced"), paced);
    }
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 429);

    // A line for one model: that model is refused once spent, the key's others are not.
    assert_eq!(ask(&s, "fbx_astra", "gpt-6-astra", &[]).await.0, 200);
    let (status, body) = ask(&s, "fbx_astra", "gpt-6-astra", &[]).await;
    assert_eq!(status, 429, "{body}");
    assert!(body.contains("on gpt-6-astra") && body.contains("usage_limit_reached"), "{body}");
    assert_eq!(used("astra"), [(Unit::Requests, 1.0, true)]);
    // Nobody else's use counts against a key.
    assert_eq!(ask(&s, "fbx_free", "gpt-6-astra", &[]).await.0, 200);
    assert!(used("free").is_empty());

    // Raising the limit in the config lets the key in again without a restart.
    let mut cfg = (*s.app.cfg()).clone();
    cfg.named_clients[0].limits = Some(vec![line(None, Some(3), "5h", &[])]);
    s.app.set_config(cfg);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 429);
}

/// One request on a path, with the key in the header the path's clients use.
async fn send(
    s: &Setup,
    method: &str,
    path: &str,
    key: (&str, &str),
    body: Option<Value>,
) -> (u16, reqwest::header::HeaderMap, Value) {
    let http = reqwest::Client::new();
    let url = format!("{}{path}", s.proxy.url);
    let mut rb = if method == "GET" { http.get(url) } else { http.post(url) };
    if !key.1.is_empty() {
        rb = rb.header(key.0, key.1);
    }
    if let Some(body) = body {
        rb = rb.json(&body);
    }
    let resp = rb.send().await.unwrap();
    let (status, headers) = (resp.status().as_u16(), resp.headers().clone());
    let text = resp.text().await.unwrap();
    (status, headers, serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

#[tokio::test]
async fn tools_find_the_models_and_a_key_reads_what_it_has_left() {
    let s = setup(|cfg, _| {
        cfg.usage.database = Some(format!("{}/usage.sqlite3", cfg.auth_dir));
        cfg.named_clients = vec![
            named("paced", Some(vec![line(None, Some(2), "5h", &[]), line(Some(50.0), None, "week", &[])])),
            NamedClient { models: vec!["gpt-6-astra".into()], ..named("narrow", None) },
        ];
    })
    .await;
    crate::policy::refresh(&s.app).await;
    let header = |headers: &reqwest::header::HeaderMap, name: &str| {
        headers.get(name).and_then(|v| v.to_str().ok()).map(String::from)
    };
    let bearer = |key: &str| format!("Bearer {key}");

    // LiteLLM's model list, on each path a tool asks and with the header Cline sends.
    for path in ["/v1/model/info", "/model/info", "/v1/v1/model/info"] {
        let (status, _, info) = send(&s, "GET", path, ("x-litellm-api-key", "fbx_paced"), None).await;
        assert_eq!(status, 200, "{path}: {info}");
        let data = info["data"].as_array().unwrap();
        assert!(data.len() > 1, "{path}: {info}");
        for entry in data {
            // Roo Code drops an entry without any of the three.
            let name = entry["model_name"].as_str().unwrap();
            assert!(!name.is_empty() && entry["litellm_params"]["model"] == name && entry["model_info"].is_object());
        }
        let astra = &data.iter().find(|m| m["model_name"] == "gpt-6-astra").unwrap()["model_info"];
        assert_eq!(astra["mode"], "chat");
        let (input, output) =
            (astra["input_cost_per_token"].as_f64().unwrap(), astra["output_cost_per_token"].as_f64().unwrap());
        assert!(input > 0.0 && input < 0.001 && output > input, "{path}: {astra}");
    }
    // A key sees the models it may use, nothing more.
    let (_, _, info) = send(&s, "GET", "/v1/model/info", ("authorization", &bearer("fbx_narrow")), None).await;
    assert_eq!(info["data"].as_array().unwrap().len(), 1, "{info}");
    assert_eq!(send(&s, "GET", "/v1/model/info", ("authorization", ""), None).await.0, 401);

    // One model by its id.
    let narrow = ("authorization", bearer("fbx_narrow"));
    let narrow = (narrow.0, narrow.1.as_str());
    let (status, _, model) = send(&s, "GET", "/v1/models/gpt-6-astra", narrow, None).await;
    assert_eq!((status, model["id"].as_str(), model["type"].as_str()), (200, Some("gpt-6-astra"), Some("model")));
    let (_, _, all) = send(&s, "GET", "/v1/models", ("authorization", &bearer("fbx_paced")), None).await;
    let other = all["data"].as_array().unwrap().iter().filter_map(|m| m["id"].as_str()).find(|id| *id != "gpt-6-astra");
    for id in ["no-such-model", other.unwrap()] {
        let (status, _, body) = send(&s, "GET", &format!("/v1/models/{id}"), narrow, None).await;
        assert_eq!((status, body["error"]["code"].as_str()), (404, Some("model_not_found")), "{id}: {body}");
    }

    // An answer tells what is left of the key's limits, in OpenAI's headers.
    let paced = ("authorization", bearer("fbx_paced"));
    let paced = (paced.0, paced.1.as_str());
    let chat = json!({"model": "gpt-6-astra", "messages": [{"role": "user", "content": "hello"}]});
    let (status, headers, body) = send(&s, "POST", "/v1/chat/completions", paced, Some(chat)).await;
    assert_eq!(status, 200, "{body}");
    let quota = header(&headers, "x-hibox-quota").unwrap();
    assert!(
        quota.starts_with("requests;w=5h;limit=2;used=1;reset=")
            && quota.contains(", usd;w=week;limit=50.00;used=0.00"),
        "{quota}"
    );
    assert_eq!(header(&headers, "x-ratelimit-limit-requests").as_deref(), Some("2"));
    assert_eq!(header(&headers, "x-ratelimit-remaining-requests").as_deref(), Some("1"));
    assert!(header(&headers, "x-ratelimit-reset-requests").unwrap().ends_with('s'));
    assert!(header(&headers, "anthropic-ratelimit-unified-status").is_none());
    // A key without limits gets none of them.
    let (_, headers, _) = send(&s, "GET", "/v1/models", narrow, None).await;
    assert!(header(&headers, "x-hibox-quota").is_none());

    // The same over Anthropic's API, and as Claude Code reads its session and weekly limits.
    let message = json!({"model": "gpt-6-astra", "max_tokens": 64, "messages": [{"role": "user", "content": "hello"}]});
    let claude = ("x-api-key", "fbx_paced");
    let (status, headers, body) = send(&s, "POST", "/v1/messages", claude, Some(message.clone())).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(header(&headers, "anthropic-ratelimit-requests-limit").as_deref(), Some("2"));
    assert_eq!(header(&headers, "anthropic-ratelimit-requests-remaining").as_deref(), Some("0"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-5h-utilization").as_deref(), Some("1.0000"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-5h-status").as_deref(), Some("allowed_warning"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-7d-status").as_deref(), Some("allowed"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-status").as_deref(), Some("allowed_warning"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-representative-claim").as_deref(), Some("five_hour"));

    // Spent: Claude Code is told which limit and when it is whole again, and not to retry.
    let (status, headers, body) = send(&s, "POST", "/v1/messages", claude, Some(message)).await;
    assert_eq!((status, body["error"]["type"].as_str()), (429, Some("rate_limit_error")), "{body}");
    assert_eq!(header(&headers, "x-should-retry").as_deref(), Some("false"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-status").as_deref(), Some("rejected"));
    assert_eq!(header(&headers, "anthropic-ratelimit-unified-representative-claim").as_deref(), Some("five_hour"));
    let resets: i64 = header(&headers, "anthropic-ratelimit-unified-reset").unwrap().parse().unwrap();
    let now = chrono::Utc::now().timestamp();
    assert!(resets > now && resets <= now + 5 * 3600 + 15 * 60 + 5, "{resets}");
    assert!(header(&headers, "x-hibox-quota").unwrap().starts_with("requests;w=5h;limit=2;used=2;"));
    assert!(header(&headers, "anthropic-ratelimit-unified-5h-status").is_none(), "the refusal says it once");

    // The key reads its own use, spent or not; nobody reads it without a key.
    let (status, headers, usage) = send(&s, "GET", "/v1/hibox/usage", paced, None).await;
    assert_eq!(status, 200, "{usage}");
    assert_eq!(header(&headers, "cache-control").as_deref(), Some("no-store"));
    assert_eq!((usage["client"].as_str(), usage["running"].as_u64()), (Some("paced"), Some(0)));
    let windows = usage["windows"].as_array().unwrap();
    assert_eq!(
        (windows[0]["unit"].as_str(), windows[0]["used"].as_f64(), windows[0]["reached"].as_bool()),
        (Some("requests"), Some(2.0), Some(true))
    );
    assert!(windows[1]["used"].as_f64().unwrap() > 0.0 && usage.get("windows_state").is_none(), "{usage}");
    let (status, _, text) = send(&s, "GET", "/v1/hibox/usage?format=line", paced, None).await;
    let text = text.as_str().unwrap();
    assert!(
        status == 200 && text.starts_with("paced \u{b7} 2/2 requests 5h 100% resets ") && text.contains(" \u{b7} $0."),
        "{text}"
    );
    let (status, _, usage) = send(&s, "GET", "/v1/hibox/usage", ("authorization", "Bearer client"), None).await;
    assert!(status == 200 && usage["note"].is_string() && usage.get("windows").is_none(), "{usage}");
    assert_eq!(send(&s, "GET", "/v1/hibox/usage", ("authorization", ""), None).await.0, 401);
    assert_eq!(send(&s, "GET", "/v1/hibox/usage", ("authorization", "Bearer wrong"), None).await.0, 401);
}

/// `running` says what a restart would cut off, so it must not depend on the key's limits.
#[tokio::test]
async fn a_key_sees_all_of_its_requests_running_whatever_its_limits() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    // A provider that answers one request for each permit the test gives.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let slow = serve(axum::Router::new().route(
        "/v1/responses",
        post({
            let (gate, mock) = (gate.clone(), Arc::new(Mock::default()));
            move |headers: HeaderMap, body: Json<Value>| {
                let (gate, mock) = (gate.clone(), mock.clone());
                async move {
                    gate.acquire().await.unwrap().forget();
                    responses(State(mock), headers, body).await
                }
            }
        }),
    ))
    .await;
    let s = setup(|cfg, _| {
        cfg.codex_websockets = false;
        cfg.codex_api_key.truncate(1);
        cfg.codex_api_key[0].base_url = Some(format!("{}/v1", slow.url));
        cfg.named_clients = vec![named("free", None), NamedClient { max_parallel: Some(3), ..named("paced", None) }];
    })
    .await;
    let running = async |key: &str| {
        let bearer = format!("Bearer {key}");
        let (status, _, usage) = send(&s, "GET", "/v1/hibox/usage", ("authorization", &bearer), None).await;
        assert_eq!(status, 200, "{usage}");
        usage["running"].as_u64()
    };
    let until = async |key: &str, wanted: u64| {
        let mut seen = None;
        for _ in 0..100 {
            seen = running(key).await;
            if seen == Some(wanted) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{key} has {wanted} running and is told {seen:?}");
    };
    assert_eq!(running("fbx_free").await, Some(0), "asking counts as no request");

    // Over HTTP, for a key without any limit, one with `max-parallel` and a shared one.
    let looks = async {
        until("fbx_free", 2).await;
        until("fbx_paced", 1).await;
        until("client", 1).await;
        gate.add_permits(4);
    };
    let (a, b, c, d, ()) = tokio::join!(
        ask(&s, "fbx_free", "gpt-up", &[]),
        ask(&s, "fbx_free", "gpt-up", &[]),
        ask(&s, "fbx_paced", "gpt-up", &[]),
        ask(&s, "client", "gpt-up", &[]),
        looks,
    );
    assert_eq!([a.0, b.0, c.0, d.0], [200; 4]);
    for key in ["fbx_free", "fbx_paced", "client"] {
        until(key, 0).await;
    }

    // Over a WebSocket: a turn counts while it runs, the open socket does not.
    let mut request =
        format!("{}/v1/responses", s.proxy.url.replace("http://", "ws://")).into_client_request().unwrap();
    request.headers_mut().insert("authorization", "Bearer fbx_free".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    until("fbx_free", 0).await;
    let looks = async {
        until("fbx_free", 1).await;
        gate.add_permits(1);
    };
    let (event, ()) = tokio::join!(websocket_turn(&mut socket), looks);
    assert_eq!(event["type"], "response.completed", "{event}");
    until("fbx_free", 0).await;
}

/// What HiBox says it took itself is its own part: not a slow provider's wait, and not the
/// time lost on an account that never answered.
#[tokio::test]
async fn a_slow_provider_is_not_counted_as_hiboxs_own_delay() {
    let s = setup(|_, _| {}).await;
    for account in ["a", "b"] {
        s.mock.acts.lock().insert((account.into(), "gpt-late".into()), Act::Late);
    }
    assert_eq!(ask(&s, "client", "gpt-late", &[]).await.0, 200);
    let late = last_request(&s);
    assert!(late.latency_ms >= 1400 && late.ttft_ms.is_some_and(|ms| ms >= 1400), "{late:?}");
    assert!(late.proxy_ms.is_some_and(|ms| ms < 700), "the provider's 1.5 s is not HiBox's: {:?}", late.proxy_ms);

    let (status, _, usage) = send(&s, "GET", "/v1/hibox/usage", ("authorization", "Bearer client"), None).await;
    let speed = &usage["recent"]["speed"];
    assert_eq!(
        (status, speed["requests"].as_u64(), speed["models"][0]["model"].as_str()),
        (200, Some(1), Some("gpt-late"))
    );
    assert!(speed["whole_ms"]["p50"].as_u64().unwrap() >= 1400 && speed["proxy_ms"]["p95"].as_u64().unwrap() < 700);

    let s = setup(|cfg, _| {
        cfg.codex_api_key[0].priority = 10;
        cfg.first_token_timeout_seconds = 1;
    })
    .await;
    s.mock.acts.lock().insert(("a".into(), "gpt-slow".into()), Act::Stall);
    assert_eq!(ask(&s, "client", "gpt-slow", &[]).await, (200, "b:gpt-slow".into()));
    let moved = last_request(&s);
    assert!(moved.attempts == 2 && moved.latency_ms >= 900, "{moved:?}");
    assert!(moved.proxy_ms.is_some_and(|ms| ms < 700), "the second spent waiting on `a`: {:?}", moved.proxy_ms);
}

/// The content log as the dashboard reads it, with a query such as `?client=kept`.
async fn recorded(s: &Setup, query: &str) -> Value {
    reqwest::get(format!("{}/api/content{query}", s.proxy.url)).await.unwrap().json().await.unwrap()
}

#[tokio::test]
async fn what_a_key_asks_and_is_answered_is_kept_only_when_its_owner_says_so() {
    let s = setup(|cfg, _| {
        cfg.named_clients = vec![NamedClient { record_content: true, ..named("kept", None) }, named("free", None)];
        cfg.content_log.max_chars = 50;
    })
    .await;
    assert_eq!(
        recorded(&s, "").await,
        json!({"records": [], "recorded": ["kept"], "keep": {"keep-days": 3, "max-mb": 20, "max-chars": 50}})
    );

    // A streamed Responses request, one over Chat that is not streamed, one over Anthropic's API.
    let (status, streamed) = ask(&s, "fbx_kept", "gpt-6-astra", &[]).await;
    assert_eq!(status, 200, "{streamed}");
    let kept = ("authorization", "Bearer fbx_kept".to_string());
    let kept = (kept.0, kept.1.as_str());
    let long = "What is the capital of Vietnam, and how many people live there today?";
    let chat = json!({"model": "gpt-6-astra", "messages": [
        {"role": "system", "content": "be brief"},
        {"role": "user", "content": "an earlier question"},
        {"role": "assistant", "content": "an earlier answer"},
        {"role": "user", "content": long},
    ]});
    let (status, _, whole) = send(&s, "POST", "/v1/chat/completions", kept, Some(chat)).await;
    assert_eq!(status, 200, "{whole}");
    let message = json!({"model": "gpt-6-astra", "max_tokens": 64, "messages": [
        {"role": "user", "content": [{"type": "text", "text": "xin chào"}]},
    ]});
    let (status, _, claude) = send(&s, "POST", "/v1/messages", ("x-api-key", "fbx_kept"), Some(message)).await;
    assert_eq!(status, 200, "{claude}");
    // Another key's requests are nobody's to read.
    assert_eq!(ask(&s, "fbx_free", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(ask(&s, "client", "gpt-6-astra", &[]).await.0, 200);

    let log = recorded(&s, "").await;
    let records = log["records"].as_array().unwrap();
    assert_eq!(records.len(), 3, "{log}");
    assert!(
        records.iter().all(|r| r["client"] == "kept" && r["status"] == 200 && r["model"] == "gpt-6-astra"),
        "{log}"
    );
    let (anthropic, chat, responses) = (&records[0], &records[1], &records[2]);
    assert!(responses["question"].as_str().unwrap().starts_with("hello "), "{responses}");
    assert_eq!(responses["answer"], json!(streamed));
    assert!(responses.get("question_cut").is_none() && responses.get("answer_cut").is_none(), "{responses}");
    assert_eq!(chat["question"], json!(long.chars().take(50).collect::<String>()), "the last one, cut at 50");
    assert_eq!(chat["question_cut"], true);
    assert_eq!(chat["answer"], whole["choices"][0]["message"]["content"]);
    assert_eq!(anthropic["question"], "xin chào");
    assert_eq!(anthropic["answer"], claude["content"][0]["text"]);
    assert!(anthropic["answer"].as_str().is_some_and(|text| !text.is_empty()), "{anthropic}");
    // The record is the request log's: the same number, so the two can be read together.
    assert!(s.app.stats.recent.lock().iter().any(|r| json!(r.id) == responses["id"]));

    // One client's, a page of them, and the page before it.
    assert_eq!(recorded(&s, "?client=free").await["records"], json!([]));
    let page = recorded(&s, "?client=kept&limit=1").await;
    assert_eq!(page["records"], json!([anthropic]));
    // The key's user is told; a key that is not recorded is told nothing.
    let (_, _, mine) = send(&s, "GET", "/v1/hibox/usage", kept, None).await;
    assert_eq!(mine["content_recorded"], true, "{mine}");
    let (_, _, theirs) = send(&s, "GET", "/v1/hibox/usage", ("authorization", "Bearer fbx_free"), None).await;
    assert!(theirs.get("content_recorded").is_none(), "{theirs}");

    // Nothing of it is in the request log or on the key's own page.
    let requests = String::from_utf8_lossy(&s.app.stats.recent_json(usize::MAX).unwrap()).into_owned();
    assert!(!requests.contains("capital of Vietnam") && !mine.to_string().contains("capital of Vietnam"));

    // Cleared on request, and switched off without a restart.
    let cleared: Value = reqwest::Client::new()
        .delete(format!("{}/api/content?client=kept", s.proxy.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cleared, json!({"removed": 3}));
    let mut cfg = (*s.app.cfg()).clone();
    cfg.named_clients[0].record_content = false;
    s.app.set_config(cfg);
    assert_eq!(ask(&s, "fbx_kept", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(
        recorded(&s, "").await,
        json!({"records": [], "recorded": [], "keep": {"keep-days": 3, "max-mb": 20, "max-chars": 50}})
    );
}

#[tokio::test]
async fn a_keys_new_sessions_gather_on_one_account_when_the_client_cache_is_on() {
    let s = setup(|cfg, _| {
        cfg.routing = crate::config::Routing::RoundRobin;
        cfg.named_clients = vec![named("laptop", None), named("desktop", None)];
    })
    .await;
    let account = |answer: &str| answer.split(':').next().unwrap().to_string();
    // Off: each new conversation of the key takes the next account in turn.
    let (_, one) = ask(&s, "fbx_laptop", "gpt-6-astra", &[]).await;
    let (_, two) = ask(&s, "fbx_laptop", "gpt-6-astra", &[]).await;
    assert_ne!(account(&one), account(&two), "{one} {two}");
    assert_ne!(last_request(&s).routing_reason, Some("client_cache"));

    let mut cfg = (*s.app.cfg()).clone();
    cfg.session_affinity_client_cache = true;
    s.app.set_config(cfg);
    let (status, first) = ask(&s, "fbx_laptop", "gpt-6-astra", &[]).await;
    assert_eq!(status, 200, "{first}");
    for _ in 0..3 {
        let (status, next) = ask(&s, "fbx_laptop", "gpt-6-astra", &[]).await;
        assert_eq!((status, account(&next)), (200, account(&first)), "{next}");
        assert_eq!(last_request(&s).routing_reason, Some("client_cache"));
    }
    // Another key is placed on its own, and then has an account of its own to come back to.
    let (_, other) = ask(&s, "fbx_desktop", "gpt-6-astra", &[]).await;
    assert_ne!(last_request(&s).routing_reason, Some("client_cache"));
    let (_, again) = ask(&s, "fbx_desktop", "gpt-6-astra", &[]).await;
    assert_eq!(account(&again), account(&other));
    assert_eq!(last_request(&s).routing_reason, Some("client_cache"));
}
