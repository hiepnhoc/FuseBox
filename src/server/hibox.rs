//! What HiBox adds for the tools that talk to it: the model list as LiteLLM gives it,
//! one model by its id, a key's own use over HTTP, and its limits in response headers.

use chrono::{DateTime, SecondsFormat, Utc};

use super::*;
use crate::config::NamedClient;
use crate::policy::limits::{Unit, Window};

// ---------------------------------------------------------------- model lists

/// One model as `/v1/models` lists it, in the fields both OpenAI's and Anthropic's
/// clients read.
pub(super) fn model_object(app: &App, id: &str, provider: &str) -> Value {
    let caps = crate::model_catalog::capabilities(app, id);
    let mut model = json!({
        "id": id, "object": "model", "created": app.started.timestamp(), "owned_by": provider,
        "type": "model", "display_name": id, "created_at": app.started.to_rfc3339(),
        "capabilities": caps,
    });
    if let Some(n) = caps.context_window {
        model["context_window"] = n.into();
        model["max_input_tokens"] = n.into();
    }
    if let Some(n) = caps.max_output_tokens {
        model["max_output_tokens"] = n.into();
        model["max_tokens"] = n.into();
    }
    model
}

/// The models this key may ask for, as the model lists show them.
fn models_for(app: &App, auth: &ClientAuth) -> Vec<(String, &'static str)> {
    let cfg = app.cfg();
    client_models(app)
        .into_iter()
        .filter(|(id, _)| auth.named(&cfg).is_none_or(|client| crate::policy::model_allowed(client, id)))
        .collect()
}

/// `GET /v1/models/{id}`: one model, or a 404 that says so. SDKs and tools ask this to
/// check an id before they use it.
pub(super) async fn model(
    State(app): State<Arc<App>>,
    Extension(auth): Extension<ClientAuth>,
    Path(id): Path<String>,
) -> Response {
    match models_for(&app, &auth).into_iter().find(|(listed, _)| *listed == id) {
        Some((id, provider)) => axum::Json(model_object(&app, &id, provider)).into_response(),
        None => {
            let mut body = formats::error_body(
                Format::Chat,
                404,
                &format!(
                    "the model `{id}` is not served here, or this key may not use it; GET /v1/models lists the ids"
                ),
            );
            body["error"]["code"] = "model_not_found".into();
            (StatusCode::NOT_FOUND, axum::Json(body)).into_response()
        }
    }
}

/// `GET /v1/model/info`, shaped as LiteLLM's: Cline, Roo Code, Kilo Code and others
/// fill their model picker from it when pointed at a LiteLLM server, with each model's
/// context size, output size and price. What is not known is left out, not guessed.
pub(super) async fn model_info(State(app): State<Arc<App>>, Extension(auth): Extension<ClientAuth>) -> Response {
    let catalogue = app.usage.as_ref().map(|store| store.catalogue());
    let data: Vec<Value> = models_for(&app, &auth)
        .into_iter()
        .map(|(id, provider)| info_entry(&app, catalogue.as_deref(), &id, provider))
        .collect();
    axum::Json(json!({ "data": data })).into_response()
}

fn info_entry(app: &App, catalogue: Option<&crate::usage::pricing::Catalogue>, id: &str, provider: &str) -> Value {
    let caps = crate::model_catalog::capabilities(app, id);
    let makes = |kind: &str| caps.output_modalities.as_ref().is_some_and(|out| out.iter().any(|m| m == kind));
    let mode = match () {
        _ if makes("text") || caps.output_modalities.is_none() => "chat",
        _ if makes("image") => "image_generation",
        _ if makes("video") => "video_generation",
        _ => "chat",
    };
    let mut info = json!({ "id": id, "key": id, "litellm_provider": provider, "mode": mode });
    if let Some(n) = caps.context_window {
        info["max_input_tokens"] = n.into();
    }
    if let Some(n) = caps.max_output_tokens {
        info["max_output_tokens"] = n.into();
        info["max_tokens"] = n.into();
    }
    if let Some(input) = &caps.input_modalities {
        info["supports_vision"] = input.iter().any(|m| m == "image").into();
    }
    if let Some(tools) = caps.tool_calling {
        info["supports_function_calling"] = tools.into();
    }
    if let Some(efforts) = &caps.reasoning_efforts {
        info["supports_reasoning"] = (!efforts.is_empty()).into();
    }
    // The price the usage pages count with. A model group has no one price.
    let priced_as = match provider {
        "claude" => "anthropic",
        "codex" => "openai",
        other => other,
    };
    let (_, upstream) = app.pool.route(id);
    if let Some(rate) = catalogue.and_then(|c| c.rate_now(priced_as, &upstream)) {
        let per_token = |nanos: i64| nanos as f64 / 1e9;
        info["input_cost_per_token"] = per_token(rate.input_nanos_per_token).into();
        info["output_cost_per_token"] = per_token(rate.output_nanos_per_token).into();
        if let Some(read) = rate.cache_read_nanos_per_token {
            info["cache_read_input_token_cost"] = per_token(read).into();
            info["supports_prompt_caching"] = true.into();
        }
        if let Some(write) = rate.cache_write_5m_nanos_per_token.or(rate.cache_write_nanos_per_token) {
            info["cache_creation_input_token_cost"] = per_token(write).into();
        }
    }
    json!({ "model_name": id, "litellm_params": { "model": id }, "model_info": info })
}

// ---------------------------------------------------------------- a key's use

/// `GET /v1/hibox/usage`: what the key that asks has used and has left, the same
/// reading as the MCP tool `hibox_my_usage`. `?format=line` answers one line of text
/// for a status line. It counts as no request: no rate, budget or usage.
pub(super) async fn usage(
    State(app): State<Arc<App>>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    req: Request,
) -> Response {
    let cfg = app.cfg();
    let provided = provided_key(&req);
    let named = provided.as_ref().and_then(|k| cfg.named_clients.iter().find(|c| crate::mgmt::constant_eq(&c.key, k)));
    let shared = provided.as_ref().is_some_and(|k| cfg.api_keys.iter().any(|a| crate::mgmt::constant_eq(a, k)));
    let identity =
        named.map(|c| c.id.clone()).or_else(|| shared.then(|| crate::affinity::scope_for_key(provided.as_deref())));
    app.clients.sync_app(&app);
    let mut resp = if query.get("format").is_some_and(|f| f == "line") {
        ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], format!("{}\n", usage_line(&app, named)))
            .into_response()
    } else {
        axum::Json(crate::mcp::key_usage(&app, identity.as_deref(), named)).into_response()
    };
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn usage_line(app: &App, client: Option<&NamedClient>) -> String {
    let Some(client) = client else { return "this key is not a named client, so its use is not counted apart".into() };
    let name = if client.label.is_empty() { &client.id } else { &client.label };
    let mut parts = vec![name.clone()];
    let windows = app.clients.windows_line(client);
    if windows.is_empty() {
        let spend = app.clients.spend(&client.id);
        parts.push(format!("{} tokens today", spend.tokens_today));
        parts.push(format!("${:.2} this month", spend.usd_month));
    } else {
        parts.push(windows);
    }
    let running = app.clients.running(&client.id);
    if let Some(cap) = client.max_parallel.filter(|n| *n > 0) {
        parts.push(format!("{running} of {cap} running"));
    }
    parts.join(" \u{b7} ")
}

// -------------------------------------------------------------- limit headers

/// A named client's limits refusing a request, with what is left of them in headers.
pub(super) fn refused(app: &App, client: &NamedClient, format: Format, denied: &crate::policy::Denied) -> Response {
    let mut resp = denied_response(format, denied);
    limit_headers(app, client, format, true, resp.headers_mut());
    resp
}

/// Sets what is left of a named client's `limits` on its answer, under the header
/// names its dialect already has. A header the answer carries already is kept.
pub(super) fn limit_headers(app: &App, client: &NamedClient, format: Format, refused: bool, headers: &mut HeaderMap) {
    let windows = app.clients.headline(client);
    // A refusal says by itself which limit is spent (`denied_response`), and so does a
    // dry pool's; only an answer that says nothing yet gets the whole reading.
    let unified = format == Format::Claude && !refused && !headers.contains_key("anthropic-ratelimit-unified-status");
    for (name, value) in limit_pairs(format, &windows, Utc::now(), unified) {
        if let (Ok(name), Ok(value)) = (HeaderName::try_from(name), HeaderValue::try_from(value))
            && !headers.contains_key(&name)
        {
            headers.insert(name, value);
        }
    }
}

fn fraction(w: &Window) -> f64 {
    if w.limit > 0.0 { w.used / w.limit } else { 1.0 }
}

/// A count as headers carry it: USD with cents, tokens and requests whole.
fn count(unit: Unit, n: f64) -> String {
    match unit {
        Unit::Usd => format!("{n:.2}"),
        Unit::Tokens | Unit::Requests => format!("{}", n.max(0.0) as u64),
    }
}

/// A wait as OpenAI writes it in `x-ratelimit-reset-*`: `1s`, `6m0s`, `1h2m3s`.
fn go_duration(seconds: i64) -> String {
    let (h, m, s) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    match (h, m) {
        (0, 0) => format!("{s}s"),
        (0, _) => format!("{m}m{s}s"),
        _ => format!("{h}h{m}m{s}s"),
    }
}

/// The headers for a set of limits, each as (name, value):
///
/// - `x-hibox-quota` on every dialect: each limit as `usd;w=5h;limit=2.00;used=1.31;reset=<unix>`.
/// - OpenAI's `x-ratelimit-*-requests` and `-tokens`, or Anthropic's
///   `anthropic-ratelimit-requests-*` and `-tokens-*`, from the fullest limit of that kind.
/// - With `unified`, what Claude Code shows as its own session and weekly limits: the
///   fullest limit of a day or less stands for the first, the fullest longer one for
///   the second.
fn limit_pairs(format: Format, windows: &[Window], now: DateTime<Utc>, unified: bool) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    if windows.is_empty() {
        return out;
    }
    let unit_name = |unit: Unit| match unit {
        Unit::Usd => "usd",
        Unit::Tokens => "tokens",
        Unit::Requests => "requests",
    };
    let items: Vec<String> = windows
        .iter()
        .map(|w| {
            let reset = w.resets_at.map(|at| format!(";reset={}", at.timestamp())).unwrap_or_default();
            format!(
                "{};w={};limit={};used={}{reset}",
                unit_name(w.unit),
                w.every,
                count(w.unit, w.limit),
                count(w.unit, w.used)
            )
        })
        .collect();
    out.push(("x-hibox-quota".into(), items.join(", ")));

    let fullest = |pick: &dyn Fn(&Window) -> bool| {
        windows.iter().filter(|w| pick(w)).max_by(|a, b| fraction(a).total_cmp(&fraction(b)))
    };
    for unit in [Unit::Requests, Unit::Tokens] {
        let Some(w) = fullest(&|w| w.unit == unit) else { continue };
        let (name, limit, left) = (unit_name(unit), count(unit, w.limit), count(unit, w.limit - w.used));
        match format {
            Format::Chat | Format::Responses => {
                out.push((format!("x-ratelimit-limit-{name}"), limit));
                out.push((format!("x-ratelimit-remaining-{name}"), left));
                if let Some(at) = w.resets_at {
                    out.push((format!("x-ratelimit-reset-{name}"), go_duration((at - now).num_seconds().max(0))));
                }
            }
            Format::Claude => {
                out.push((format!("anthropic-ratelimit-{name}-limit"), limit));
                out.push((format!("anthropic-ratelimit-{name}-remaining"), left));
                if let Some(at) = w.resets_at {
                    out.push((
                        format!("anthropic-ratelimit-{name}-reset"),
                        at.to_rfc3339_opts(SecondsFormat::Secs, true),
                    ));
                }
            }
            Format::Gemini => {}
        }
    }

    if unified {
        let mut worst: Option<(&str, &Window, i64)> = None;
        for (slot, claim, w) in [
            ("5h", "five_hour", fullest(&|w| w.every.hours() <= 24)),
            ("7d", "seven_day", fullest(&|w| w.every.hours() > 24)),
        ] {
            let Some(w) = w else { continue };
            // An unused rolling limit has nothing to reset; its length from now is the
            // latest it could matter.
            let resets = w.resets_at.unwrap_or(now + chrono::Duration::hours(i64::from(w.every.hours()))).timestamp();
            let name = |field: &str| format!("anthropic-ratelimit-unified-{slot}-{field}");
            out.push((name("utilization"), format!("{:.4}", fraction(w).clamp(0.0, 1.0))));
            out.push((name("reset"), resets.to_string()));
            out.push((name("status"), status(w).into()));
            if worst.is_none_or(|(_, held, _)| fraction(w) > fraction(held)) {
                worst = Some((claim, w, resets));
            }
        }
        if let Some((claim, w, resets)) = worst {
            out.push(("anthropic-ratelimit-unified-status".into(), status(w).into()));
            out.push(("anthropic-ratelimit-unified-representative-claim".into(), claim.into()));
            out.push(("anthropic-ratelimit-unified-reset".into(), resets.to_string()));
        }
    }
    out
}

/// On an answer that was given, a limit is at most near its end: the refusal that
/// follows a spent one says `rejected` itself.
fn status(w: &Window) -> &'static str {
    if w.reached || w.warn.is_some() { "allowed_warning" } else { "allowed" }
}

#[cfg(test)]
#[path = "hibox_tools_tests.rs"]
mod tests;
