//! HiBox as a Model Context Protocol server: `POST /mcp`, where the coding agents that
//! send their model requests through here can also ask what is available: which models
//! can be served now, how much quota is left, what needs the owner.
//!
//! Read-only, and off until `mcp.enabled` is set. A client key signs in, as on
//! `/v1/fusebox/status`; the management key never does. Any client key sees the pool;
//! clients named in `mcp.account-details` also see each account by name.
//!
//! The server is *dual-era*: it answers the stateless revision of the protocol
//! (2026-07-28, every request carrying its version in `_meta`) and the earlier
//! revisions that open with `initialize`. No tool needs a session, so the earlier ones
//! are served without one.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::state::App;

#[cfg(test)]
mod tests;
mod tools;
pub(crate) use tools::key_usage;

/// `mcp:` in config.yaml.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", default)]
pub struct Config {
    pub enabled: bool,
    /// Named clients (by id) that may see accounts by name; `*` is everyone who signs in.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub account_details: Vec<String>,
}

impl Config {
    pub fn is_off(&self) -> bool {
        self == &Self::default()
    }
}

/// Revisions that carry their version on every request.
const MODERN: &[&str] = &["2026-07-28"];
/// Revisions that open with `initialize`, newest first.
const LEGACY: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
const VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";
const MAX_BODY: usize = 64 << 10;
/// Calls a key may make in one minute.
const CALLS_PER_MINUTE: u32 = 120;

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const SERVER_ERROR: i64 = -32000;
const HEADER_MISMATCH: i64 = -32020;
const UNSUPPORTED_VERSION: i64 = -32022;

const INSTRUCTIONS: &str = "HiBox is the proxy this agent's model requests go through. These tools only read: \
     which models can be served right now, how much quota the accounts have left, what this key has used, and what \
     needs the owner's attention. Call hibox_status when requests fail with 429 or 503, and hibox_models before \
     choosing a model for long work.";

/// What a caller may see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Level {
    /// Counts, pooled quota, model availability and the key's own usage.
    Pool,
    /// Also each account by name, its errors and the link to fix it.
    Accounts,
}

/// Who is asking, once signed in.
pub(crate) struct Caller {
    /// What the request log files this key's requests under: a named client's id, a
    /// shared key's hash, or nothing on a proxy without keys.
    pub identity: Option<String>,
    pub client: Option<crate::config::NamedClient>,
    pub level: Level,
}

/// Calls per key in the current minute.
#[derive(Default)]
pub struct Calls(Mutex<HashMap<String, (i64, u32)>>);

impl Calls {
    /// Counts one call, or says how many seconds until the next is allowed.
    fn take(&self, key: &str, now: i64) -> Result<(), u64> {
        let minute = now.div_euclid(60);
        let mut calls = self.0.lock();
        if calls.len() > 1024 {
            calls.retain(|_, (at, _)| *at == minute);
        }
        let entry = calls.entry(key.to_string()).or_insert((minute, 0));
        if entry.0 != minute {
            *entry = (minute, 0);
        }
        if entry.1 >= CALLS_PER_MINUTE {
            return Err((60 - now.rem_euclid(60)) as u64);
        }
        entry.1 += 1;
        Ok(())
    }
}

/// A JSON-RPC error and the HTTP status it travels with.
pub(crate) struct Failure {
    status: StatusCode,
    code: i64,
    message: String,
    data: Option<Value>,
}

impl Failure {
    fn new(status: StatusCode, code: i64, message: impl Into<String>) -> Self {
        Self { status, code, message: message.into(), data: None }
    }

    /// A request that is well formed and asks for something that isn't there.
    pub(crate) fn params(message: impl Into<String>) -> Self {
        Self::new(StatusCode::OK, INVALID_PARAMS, message)
    }

    fn mismatch(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, HEADER_MISMATCH, message)
    }

    fn response(self, id: Value) -> Response {
        let mut error = json!({ "code": self.code, "message": self.message });
        if let Some(data) = self.data {
            error["data"] = data;
        }
        answer(self.status, json!({ "jsonrpc": "2.0", "id": id, "error": error }))
    }
}

pub fn router() -> Router<Arc<App>> {
    // Other methods get 405: there is no stream to open with GET and no session to end.
    Router::new().route("/mcp", post(handle))
}

fn answer(status: StatusCode, body: Value) -> Response {
    let mut response = (status, axum::Json(body)).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn refused(status: u16, message: &str) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN);
    let mut response = Failure::new(status, SERVER_ERROR, message).response(Value::Null);
    if status == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    response
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim)
}

/// Whether a web page on another site sent this. Agents send no `Origin`; a browser
/// names the page's, which must be the host the request was sent to.
fn foreign_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = header_text(headers, "origin") else { return false };
    let page = url::Url::parse(origin).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
    let host = header_text(headers, "host").map(|h| {
        let h = h.to_ascii_lowercase();
        match h.strip_prefix('[') {
            Some(rest) => format!("[{}]", rest.split(']').next().unwrap_or_default()),
            None => {
                h.rsplit_once(':').filter(|(_, port)| port.parse::<u16>().is_ok()).map_or(h.clone(), |(n, _)| n.into())
            }
        }
    });
    page.is_none() || page != host
}

/// Signs the request in as `status_auth` does: any client key, never a collector's or
/// the management key, with a named client's expiry and address list applied. It counts
/// as no model request. A refusal is the status and the words for it.
fn sign_in(app: &App, req: &Request) -> Result<Caller, (u16, String)> {
    let no = |status: u16, message: &str| Err((status, message.to_string()));
    let cfg = app.cfg();
    // Headers only: an MCP client's key never belongs in a URL, whatever `allow-query-key` says.
    let provided = crate::server::provided_header_key(req);
    if provided.as_deref().is_some_and(|k| k.starts_with("fbxc_")) {
        return no(401, "invalid or missing API key");
    }
    let named = provided.as_ref().and_then(|k| cfg.named_clients.iter().find(|c| crate::mgmt::constant_eq(&c.key, k)));
    let open = cfg.api_keys.is_empty() && cfg.named_clients.is_empty();
    let shared = provided.as_ref().is_some_and(|k| cfg.api_keys.iter().any(|a| crate::mgmt::constant_eq(a, k)));
    if !open && named.is_none() && !shared {
        return no(401, "invalid or missing API key");
    }
    if open
        && cfg.is_loopback()
        && let Some(problem) = crate::mgmt::foreign_page(req)
    {
        return no(403, problem);
    }
    if let Some(client) = named
        && let Err(denied) = app.clients.admit_status(client, req.headers())
    {
        return no(denied.status, &denied.message);
    }
    let everyone = cfg.mcp.account_details.iter().any(|id| id == "*");
    let listed = named.is_some_and(|c| cfg.mcp.account_details.iter().any(|id| id == &c.id));
    Ok(Caller {
        identity: named
            .map(|c| c.id.clone())
            .or_else(|| shared.then(|| crate::affinity::scope_for_key(provided.as_deref()))),
        client: named.cloned(),
        level: if everyone || listed { Level::Accounts } else { Level::Pool },
    })
}

async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    if !app.cfg().mcp.enabled {
        return refused(404, "the MCP endpoint is off; set `mcp: { enabled: true }` in config.yaml");
    }
    if foreign_origin(req.headers()) {
        return refused(403, "web pages on other sites can't use this endpoint");
    }
    let caller = match sign_in(&app, &req) {
        Ok(caller) => caller,
        Err((status, message)) => return refused(status, &message),
    };
    if let Err(wait) = app.mcp_calls.take(caller.identity.as_deref().unwrap_or(""), chrono::Utc::now().timestamp()) {
        let mut response = refused(429, "too many calls; this endpoint takes 120 a minute for each key");
        response.headers_mut().insert(header::RETRY_AFTER, wait.into());
        return response;
    }
    let (parts, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else {
        return Failure::new(StatusCode::PAYLOAD_TOO_LARGE, INVALID_REQUEST, "the request is over 64 KB")
            .response(Value::Null);
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return Failure::new(StatusCode::BAD_REQUEST, PARSE_ERROR, "the body is not JSON").response(Value::Null);
    };
    let invalid = |why: &str| Failure::new(StatusCode::BAD_REQUEST, INVALID_REQUEST, why).response(Value::Null);
    let Some(object) = message.as_object() else {
        return invalid("the body must be one JSON-RPC message; batches are not supported");
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return invalid("`jsonrpc` must be \"2.0\"");
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        // A response from the client: there is nothing here it could be answering.
        if object.contains_key("result") || object.contains_key("error") {
            return StatusCode::ACCEPTED.into_response();
        }
        return invalid("`method` is missing");
    };
    let id = match object.get("id") {
        // A notification: accepted, and answered with nothing.
        None => return StatusCode::ACCEPTED.into_response(),
        Some(id) if id.is_string() || id.is_number() => id.clone(),
        Some(_) => return invalid("`id` must be text or a number"),
    };
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    if !params.is_null() && !params.is_object() {
        return Failure::params("`params` must be an object").response(id);
    }
    match serve(&app, &caller, &parts.headers, method, &params) {
        Ok(result) => answer(StatusCode::OK, json!({ "jsonrpc": "2.0", "id": id, "result": result })),
        Err(failure) => failure.response(id),
    }
}

/// Which era a request speaks, and its answer.
fn serve(app: &App, caller: &Caller, headers: &HeaderMap, method: &str, params: &Value) -> Result<Value, Failure> {
    let in_body = params["_meta"][VERSION_KEY].as_str();
    let in_header = header_text(headers, "mcp-protocol-version");
    let modern = method != "initialize"
        && (in_body.is_some() || method == "server/discover" || in_header.is_some_and(|v| !LEGACY.contains(&v)));
    if !modern {
        // Before 2025-06-18 clients sent no version header; later ones name the
        // revision `initialize` settled on.
        return match method {
            "initialize" => Ok(initialize(params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools::definitions(caller.level) })),
            "tools/call" => tools::call(app, caller, params),
            _ => Err(Failure::new(StatusCode::OK, METHOD_NOT_FOUND, format!("Method not found: {method}"))),
        };
    }
    // The body is the source of truth, and the headers that mirror it must agree.
    let (Some(in_body), Some(in_header)) = (in_body, in_header) else {
        return Err(Failure::mismatch(if in_body.is_none() {
            format!("the request's `_meta` must carry `{VERSION_KEY}`")
        } else {
            "the MCP-Protocol-Version header is missing".into()
        }));
    };
    if in_body != in_header {
        return Err(Failure::mismatch(format!(
            "Header mismatch: MCP-Protocol-Version header value '{in_header}' does not match body value '{in_body}'"
        )));
    }
    if !MODERN.contains(&in_body) {
        return Err(unsupported(in_body));
    }
    mirrored(headers, "mcp-method", Some(method))?;
    if method == "tools/call" {
        mirrored(headers, "mcp-name", params["name"].as_str())?;
    }
    let mut result = match method {
        "server/discover" => json!({
            "supportedVersions": versions(),
            "capabilities": { "tools": {} },
            "_meta": { SERVER_INFO_KEY: server_info() },
            "instructions": INSTRUCTIONS,
        }),
        "tools/list" => json!({ "tools": tools::definitions(caller.level) }),
        "tools/call" => tools::call(app, caller, params)?,
        _ => {
            return Err(Failure::new(StatusCode::NOT_FOUND, METHOD_NOT_FOUND, format!("Method not found: {method}")));
        }
    };
    result["resultType"] = "complete".into();
    Ok(result)
}

fn versions() -> Vec<&'static str> {
    MODERN.iter().chain(LEGACY).copied().collect()
}

fn server_info() -> Value {
    json!({ "name": "hibox", "title": "HiBox", "version": env!("CARGO_PKG_VERSION") })
}

fn unsupported(requested: &str) -> Failure {
    Failure {
        status: StatusCode::BAD_REQUEST,
        code: UNSUPPORTED_VERSION,
        message: "Unsupported protocol version".into(),
        data: Some(json!({ "supported": versions(), "requested": requested })),
    }
}

/// The handshake of the earlier revisions: the client's version when it is one served
/// here, otherwise the newest of them, which the client accepts or leaves.
fn initialize(params: &Value) -> Value {
    let asked = params["protocolVersion"].as_str().unwrap_or_default();
    let version = LEGACY.iter().find(|v| **v == asked).unwrap_or(&LEGACY[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": server_info(),
        "instructions": INSTRUCTIONS,
    })
}

/// A header that mirrors a body value must be there and say the same.
fn mirrored(headers: &HeaderMap, name: &str, in_body: Option<&str>) -> Result<(), Failure> {
    let Some(sent) = header_text(headers, name) else {
        return Err(Failure::mismatch(format!("Header mismatch: the {name} header is missing")));
    };
    let Some(sent) = decoded(sent) else {
        return Err(Failure::mismatch(format!("Header mismatch: the {name} header is not valid Base64")));
    };
    if Some(sent.as_str()) != in_body {
        return Err(Failure::mismatch(format!(
            "Header mismatch: {name} header value '{sent}' does not match body value '{}'",
            in_body.unwrap_or_default()
        )));
    }
    Ok(())
}

/// A header value as its sender meant it: plain, or Base64 between `=?base64?` and `?=`
/// when it would not travel as plain ASCII.
fn decoded(value: &str) -> Option<String> {
    use base64::Engine;
    match value.strip_prefix("=?base64?").and_then(|v| v.strip_suffix("?=")) {
        Some(encoded) => String::from_utf8(base64::engine::general_purpose::STANDARD.decode(encoded).ok()?).ok(),
        None => Some(value.to_string()),
    }
}
