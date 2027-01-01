//! The tools `POST /mcp` offers. All of them read; none changes anything.
//!
//! Nothing here returns a token, a key or a credential file's path, at either level.
//! The pool tools name no account either: counts and pooled numbers only.

use std::collections::BTreeSet;

use chrono::Utc;
use serde_json::{Value, json};

use super::{Caller, Failure, Level};
use crate::state::App;

/// Errors of a key's own requests that `hibox_my_usage` lists.
const ERRORS_SHOWN: usize = 5;
/// An error's text is cut to this many characters.
const ERROR_CHARS: usize = 300;

struct Tool {
    name: &'static str,
    title: &'static str,
    description: &'static str,
    level: Level,
    input: fn() -> Value,
    output: fn() -> Value,
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "hibox_status",
        title: "HiBox status",
        description: "Whether HiBox can serve requests right now: how many accounts are ready, paused, waiting on \
                      their owner or switched off, and for each provider the pooled quota used and when it next \
                      resets. Call it before long work, or when requests fail with 429 or 503.",
        level: Level::Pool,
        input: no_arguments,
        output: || {
            json!({
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": ["ready", "unavailable"] },
                    "accounts": { "type": "object", "description": "total, ready, cooling, held (waiting on the owner), disabled" },
                    "providers": { "type": "array", "items": { "type": "object" } },
                    "pools": { "type": "array", "items": { "type": "object" }, "description": "pooled quota per provider and window, used in percent" },
                    "models": { "type": "integer" },
                },
                "required": ["status", "accounts", "providers", "pools"],
            })
        },
    },
    Tool {
        name: "hibox_models",
        title: "Models HiBox serves",
        description: "The models this key may use and whether each can be served right now: how many accounts \
                      serve it, how many are ready, and when it is back if none is. Pass `model` to ask about \
                      one. Models whose `output` lists `image` or `video` make media, the rest answer in text.",
        level: Level::Pool,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "model": { "type": "string", "description": "One model id, as /v1/models lists it. Leave out for all." },
                },
                "additionalProperties": false,
            })
        },
        output: || {
            json!({
                "type": "object",
                "properties": {
                    "total": { "type": "integer" },
                    "available": { "type": "integer" },
                    "models": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "provider": { "type": "string" },
                                "available": { "type": "boolean" },
                                "accounts": { "type": "integer" },
                                "ready": { "type": "integer" },
                                "back_at": { "type": "string", "description": "when the first paused account returns" },
                                "why": { "type": "string", "description": "why it can't be served now" },
                                "context_window": { "type": "integer" },
                                "output": { "type": "array", "items": { "type": "string" } },
                            },
                            "required": ["id", "provider", "available", "accounts", "ready"],
                        },
                    },
                },
                "required": ["total", "available", "models"],
            })
        },
    },
    Tool {
        name: "hibox_my_usage",
        title: "This key's usage",
        description: "What this client key used: tokens today and estimated spend this month beside its limits, \
                      each of its limits with what is used and when it resets, and its recent requests with the \
                      errors of those that failed, how much of their input came from the prompt cache and how fast they were answered. Call it to see why a request failed, how close the key is \
                      to a limit, whether the cache is hit, or whether a slow answer is the provider's or HiBox's.",
        level: Level::Pool,
        input: no_arguments,
        output: || {
            json!({
                "type": "object",
                "properties": {
                    "client": { "type": "string" },
                    "tokens_today": { "type": "integer" },
                    "usd_month": { "type": "number", "description": "estimated at API list prices" },
                    "limits": { "type": "object" },
                    "windows": {
                        "type": "array", "items": { "type": "object" },
                        "description": "each limit of this key: unit (usd, tokens, requests), every (5h, day, week, month), limit, used, percent, reached, resets_at",
                    },
                    "windows_state": { "type": "string", "description": "present while the limits' use is not read yet (refreshing, stale, unavailable, disabled): the numbers in `windows` are not to be trusted then" },
                    "content_recorded": { "type": "boolean", "description": "present and true when the owner keeps what this key asks and is answered: the last user message and the answer's text, for a few days" },
                    "running": { "type": "integer", "description": "this key's model requests in flight right now, whatever its limits: what a restart would cut off. Other keys' requests are not in it" },
                    "recent": {
                        "type": "object",
                        "description": "this key's requests still in the request log; `cache` is the part of their input the providers read from their prompt caches: percent, input_tokens, from_cache, and the same for each model. A provider that does not say (kiro, museai) is left out, and without any that says there is no `cache`. `speed` is how fast the answered ones were, in milliseconds, as p50 (the middle) and p95: first_word_ms, whole_ms, and proxy_ms, the part HiBox itself took before the provider had the request; the same for each model",
                    },
                    "last_errors": { "type": "array", "items": { "type": "object" } },
                },
                "required": ["recent", "last_errors"],
            })
        },
    },
    Tool {
        name: "hibox_accounts",
        title: "HiBox accounts",
        description: "Every account behind HiBox by name: its provider and plan, whether it is ready and why not, \
                      its quota windows, its last error and the page where a held account is verified. Pass \
                      `provider` for one provider's accounts.",
        level: Level::Accounts,
        input: || {
            json!({
                "type": "object",
                "properties": {
                    "provider": { "type": "string", "description": "A provider as hibox_status names it, such as codex, claude or kiro." },
                },
                "additionalProperties": false,
            })
        },
        output: || {
            json!({
                "type": "object",
                "properties": {
                    "accounts": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "provider": { "type": "string" },
                                "plan": { "type": "string" },
                                "state": { "type": "string", "enum": ["ready", "partly_paused", "paused", "waiting_on_owner", "off", "watch_only"] },
                                "paused": { "type": "object" },
                                "error": { "type": "string" },
                                "hold": { "type": "object" },
                                "quota": { "type": "array", "items": { "type": "object" } },
                                "models": { "type": "integer" },
                                "last_used": { "type": "string" },
                            },
                            "required": ["name", "provider", "state"],
                        },
                    },
                },
                "required": ["accounts"],
            })
        },
    },
    Tool {
        name: "hibox_problems",
        title: "What needs the owner",
        description: "What HiBox's owner should look at, worst first: an account to verify or sign in again, a \
                      token refused, quota running out early, a disk filling up. Empty when all is well.",
        level: Level::Accounts,
        input: no_arguments,
        output: || {
            json!({
                "type": "object",
                "properties": {
                    "problems": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "level": { "type": "string" },
                                "kind": { "type": "string" },
                                "provider": { "type": "string" },
                                "account": { "type": "string" },
                                "title": { "type": "string" },
                                "detail": { "type": "string" },
                                "until": { "type": "string" },
                                "link": { "type": "string" },
                            },
                            "required": ["level", "kind", "title"],
                        },
                    },
                },
                "required": ["problems"],
            })
        },
    },
];

fn no_arguments() -> Value {
    json!({ "type": "object", "additionalProperties": false })
}

fn allowed(tool: &Tool, level: Level) -> bool {
    tool.level == Level::Pool || level == Level::Accounts
}

/// The tools a caller of this level is offered, in a fixed order.
pub(super) fn definitions(level: Level) -> Vec<Value> {
    TOOLS
        .iter()
        .filter(|tool| allowed(tool, level))
        .map(|tool| {
            json!({
                "name": tool.name,
                "title": tool.title,
                "description": tool.description,
                "inputSchema": (tool.input)(),
                "outputSchema": (tool.output)(),
                "annotations": {
                    "title": tool.title,
                    "readOnlyHint": true,
                    "destructiveHint": false,
                    "idempotentHint": true,
                    "openWorldHint": false,
                },
            })
        })
        .collect()
}

/// `tools/call`. A tool that ran and has nothing good to say answers a result marked
/// `isError`, which the model reads; only a call that names no tool is a protocol error.
pub(super) fn call(app: &App, caller: &Caller, params: &Value) -> Result<Value, Failure> {
    let Some(name) = params["name"].as_str() else {
        return Err(Failure::params("`name` is missing"));
    };
    let Some(tool) = TOOLS.iter().find(|tool| tool.name == name) else {
        return Err(Failure::params(format!("Unknown tool: {name}")));
    };
    if !allowed(tool, caller.level) {
        return Err(Failure::params(format!(
            "Unknown tool: {name} (it names accounts, so it is for clients listed under mcp.account-details)"
        )));
    }
    let arguments = match &params["arguments"] {
        Value::Null => json!({}),
        Value::Object(_) => params["arguments"].clone(),
        _ => return Err(Failure::params("`arguments` must be an object")),
    };
    let outcome = match name {
        "hibox_status" => Ok(crate::server::pool_status(app)),
        "hibox_models" => models(app, caller, &arguments),
        "hibox_my_usage" => Ok(my_usage(app, caller)),
        "hibox_accounts" => accounts(app, &arguments),
        "hibox_problems" => Ok(problems(app)),
        _ => unreachable!("every tool in TOOLS is handled"),
    };
    Ok(match outcome.map(without_nulls) {
        Ok(data) => json!({
            // The same JSON as text, for clients that show only text.
            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&data).unwrap_or_default() }],
            "structuredContent": data,
            "isError": false,
        }),
        Err(problem) => json!({ "content": [{ "type": "text", "text": problem }], "isError": true }),
    })
}

/// Leaves out what has no value. Each tool's schema names the type a field has when it
/// is there, and a client that checks results against it would refuse a `null`.
fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, without_nulls(v))).collect())
        }
        Value::Array(list) => Value::Array(list.into_iter().map(without_nulls).collect()),
        other => other,
    }
}

/// An optional text argument: absent, or text that isn't blank.
fn text_argument<'a>(arguments: &'a Value, name: &str) -> Result<Option<&'a str>, String> {
    match &arguments[name] {
        Value::Null => Ok(None),
        Value::String(text) if !text.trim().is_empty() => Ok(Some(text.trim())),
        _ => Err(format!("`{name}` must be text")),
    }
}

/// How one model stands across the accounts that serve it.
#[derive(Default)]
struct Standing {
    accounts: usize,
    ready: usize,
    paused: usize,
    held: usize,
    off: usize,
    back_at: Option<chrono::DateTime<Utc>>,
}

/// A model's standing; a group's is that of its members taken together, each account once.
fn standing(app: &App, cfg: &crate::config::Config, id: &str) -> Standing {
    let members: Vec<&str> = match cfg.model_groups.get(id) {
        Some(group) => group.models.iter().map(String::as_str).collect(),
        None => vec![id],
    };
    let mut seen = BTreeSet::new();
    let mut standing = Standing::default();
    for member in members {
        let (member, _) = crate::ir::split_model_suffix(member);
        let (only, model) = app.pool.route(&member);
        let model = app.pool.canonical(&model, only.as_ref());
        for account in app.pool.all() {
            if app.pool.resolve_account(&account, &model, only.as_ref()).is_none() || !seen.insert(account.id.clone()) {
                continue;
            }
            standing.accounts += 1;
            // Each of these takes the account's lock for itself.
            let held = account.held_out();
            let off = account.state.lock().disabled;
            let paused = account.cooling_until(&model);
            if off {
                standing.off += 1;
            } else if held {
                standing.held += 1;
            } else if let Some(until) = paused {
                standing.paused += 1;
                standing.back_at = Some(standing.back_at.map_or(until, |at| at.min(until)));
            } else {
                standing.ready += 1;
            }
        }
    }
    standing
}

fn models(app: &App, caller: &Caller, arguments: &Value) -> Result<Value, String> {
    let cfg = app.cfg();
    let wanted = text_argument(arguments, "model")?.map(|model| crate::ir::split_model_suffix(model).0);
    let listed: Vec<(String, &'static str)> = crate::server::listed_models(app)
        .into_iter()
        .filter(|(id, _)| caller.client.as_ref().is_none_or(|client| crate::policy::model_allowed(client, id)))
        .filter(|(id, _)| wanted.as_ref().is_none_or(|wanted| wanted == id))
        .collect();
    if let (Some(wanted), true) = (&wanted, listed.is_empty()) {
        return Err(format!(
            "`{wanted}` is not a model this key can use. Call hibox_models with no arguments for the list."
        ));
    }
    let models: Vec<Value> = listed
        .into_iter()
        .map(|(id, provider)| {
            let s = standing(app, &cfg, &id);
            let caps = crate::model_catalog::capabilities(app, &id);
            let mut model = json!({
                "id": id, "provider": provider, "available": s.ready > 0, "accounts": s.accounts, "ready": s.ready,
            });
            if s.ready == 0 {
                model["why"] = if s.accounts == 0 {
                    "no account serves it".into()
                } else if s.paused > 0 {
                    "its accounts are paused (a rate limit, spent quota or a recent error)".into()
                } else if s.held > 0 {
                    "its accounts wait on the owner (a sign-in to renew or an account to verify)".into()
                } else {
                    "its accounts are switched off".into()
                };
                if let Some(at) = s.back_at {
                    model["back_at"] = at.to_rfc3339().into();
                }
            }
            if let Some(window) = caps.context_window {
                model["context_window"] = window.into();
            }
            if let Some(output) = caps.output_modalities {
                model["output"] = json!(output);
            }
            model
        })
        .collect();
    let available = models.iter().filter(|model| model["available"] == true).count();
    Ok(json!({ "total": models.len(), "available": available, "models": models }))
}

fn my_usage(app: &App, caller: &Caller) -> Value {
    key_usage(app, caller.identity.as_deref(), caller.client.as_ref())
}

/// What a key has used and what it has left: the tool's answer, and that of
/// `GET /v1/hibox/usage`.
pub(crate) fn key_usage(app: &App, identity: Option<&str>, client: Option<&crate::config::NamedClient>) -> Value {
    let (mut requests, mut ok, mut failed, mut cancelled) = (0u64, 0u64, 0u64, 0u64);
    let mut since = None;
    let mut errors = Vec::new();
    let mut cache = crate::usage::cache_share::Recent::default();
    let mut speed = crate::usage::speed::Recent::default();
    {
        let recent = app.stats.recent.lock();
        // Newest last in the log; the errors are listed newest first.
        for log in recent.iter().rev().filter(|log| log.key.as_deref() == identity) {
            requests += 1;
            since = Some(log.ts);
            cache.add(&log.provider, &log.model, log.input_tokens, log.cache_tokens);
            speed.add(&log.provider, &log.model, log.status, log.ttft_ms, log.latency_ms, log.proxy_ms);
            match log.status {
                499 => cancelled += 1,
                status if status >= 400 => {
                    failed += 1;
                    if errors.len() < ERRORS_SHOWN {
                        let text: String = log.error.as_deref().unwrap_or_default().chars().take(ERROR_CHARS).collect();
                        errors.push(json!({
                            "at": log.ts.to_rfc3339(), "model": log.model, "provider": log.provider,
                            "status": status, "attempts": log.attempts, "error": text,
                        }));
                    }
                }
                _ => ok += 1,
            }
        }
    }
    let mut usage = json!({
        "recent": {
            "requests": requests, "ok": ok, "failed": failed, "cancelled": cancelled,
            "since": since.map(|at: chrono::DateTime<Utc>| at.to_rfc3339()),
        },
        "last_errors": errors,
    });
    if let Some(cache) = cache.value() {
        usage["recent"]["cache"] = cache;
    }
    if let Some(speed) = speed.value() {
        usage["recent"]["speed"] = speed;
    }
    usage["running"] = app.addresses.running(identity.unwrap_or_default()).into();
    match client {
        Some(client) => {
            let spend = app.clients.spend(&client.id);
            usage["client"] = (if client.label.is_empty() { &client.id } else { &client.label }).clone().into();
            usage["tokens_today"] = spend.tokens_today.into();
            usage["usd_month"] = spend.usd_month.into();
            usage["limits"] = json!({
                "tokens_per_day": client.tokens_per_day,
                "usd_per_month": client.usd_per_month,
                "requests_per_minute": client.requests_per_minute,
                "expires": client.expires.map(|day| day.to_string()),
                "max_parallel": client.max_parallel,
            });
            // Each line of the key's `limits` with its use and when it resets.
            usage["windows"] = json!(app.clients.windows(client));
            // The people using a key are told when what they send is kept.
            if client.record_content {
                usage["content_recorded"] = true.into();
            }
            // Until the use is read (the first seconds after a start) the lines say 0.
            if !client_windows_known(app, &usage["windows"]) {
                usage["windows_state"] = json!(app.clients.windows_state());
            }
        }
        // Tokens and spend are counted for named clients only.
        None => usage["note"] = "this key is not a named client, so its tokens and spend are not counted apart".into(),
    }
    usage
}

fn client_windows_known(app: &App, windows: &Value) -> bool {
    windows.as_array().is_none_or(Vec::is_empty) || app.clients.windows_state() == crate::policy::AccountingState::Ready
}

fn accounts(app: &App, arguments: &Value) -> Result<Value, String> {
    let wanted = text_argument(arguments, "provider")?.map(str::to_ascii_lowercase);
    let all = app.pool.all();
    // An OpenAI-compatible provider goes by the name its config entry gives it.
    fn provider_of(account: &crate::accounts::Account) -> String {
        account.group.clone().unwrap_or_else(|| account.provider.as_str().to_string())
    }
    if let Some(wanted) = &wanted
        && !all.iter().any(|a| &provider_of(a).to_ascii_lowercase() == wanted || a.provider.as_str() == wanted)
    {
        let known: BTreeSet<String> = all.iter().map(|a| provider_of(a)).collect::<BTreeSet<_>>();
        return Err(format!(
            "no account is of provider `{wanted}`. The providers here are: {}.",
            known.into_iter().collect::<Vec<_>>().join(", ")
        ));
    }
    let listed: Vec<Value> = all
        .iter()
        .filter(|a| {
            wanted.as_ref().is_none_or(|w| &provider_of(a).to_ascii_lowercase() == w || a.provider.as_str() == w)
        })
        .map(|account| {
            // Before the snapshot, which takes the account's lock too.
            let held = account.held_out();
            let snapshot = account.snapshot();
            let text = |key: &str| snapshot[key].as_str().filter(|text| !text.is_empty());
            let paused: serde_json::Map<String, Value> = snapshot["cooldowns"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(model, until)| {
                    (model.clone(), json!({ "until": until, "why": snapshot["cooldown_kinds"][model] }))
                })
                .collect();
            let state = if !snapshot["watch"].is_null() {
                "watch_only"
            } else if snapshot["disabled"] == true {
                "off"
            } else if held {
                "waiting_on_owner"
            } else if paused.contains_key("*") {
                "paused"
            } else if !paused.is_empty() {
                "partly_paused"
            } else {
                "ready"
            };
            let quota: Vec<Value> = snapshot["quota"]["windows"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|w| {
                    json!({
                        "window": w["name"], "used_percent": w["used"], "resets_at": w["resets_at"], "model": w["model"],
                    })
                })
                .collect();
            let hold = &snapshot["google_hold"];
            json!({
                "name": text("label").or(text("email")).or(text("file")).unwrap_or(&account.id),
                "provider": provider_of(account),
                "sign_in": snapshot["kind"],
                "plan": snapshot["quota"]["plan_name"].as_str().or(snapshot["quota"]["plan"].as_str()),
                "state": state,
                "paused": paused,
                "error": snapshot["last_error"],
                "hold": if hold.is_null() { Value::Null } else {
                    json!({ "kind": hold["kind"], "message": hold["message"], "link": hold["link"] })
                },
                "quota": quota,
                "models": snapshot["models"].as_array().map_or(0, Vec::len),
                "last_used": snapshot["last_used"],
            })
        })
        .collect();
    Ok(json!({ "accounts": listed }))
}

fn problems(app: &App) -> Value {
    let (shown, _) = crate::push::listed_faults(app);
    let problems: Vec<Value> = shown
        .as_array()
        .into_iter()
        .flatten()
        .map(|fault| {
            // The page where the owner settles it, when the account is held for one.
            let link = fault["account_id"]
                .as_str()
                .and_then(|id| app.pool.get(id))
                .and_then(|account| account.state.lock().google_hold.as_ref().and_then(|hold| hold.link.clone()));
            json!({
                "level": fault["level"], "kind": fault["kind"], "provider": fault["provider_name"],
                "account": fault["label"], "title": fault["title"], "detail": fault["detail"], "until": fault["until"],
                "link": link,
            })
        })
        .collect();
    json!({ "problems": problems })
}
