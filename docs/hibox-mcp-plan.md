# HiBox as an MCP server: plan

Written 2026-12-10. Built on 2026-12-12 as planned (steps 1 to 4; of step 5, Claude Code 2.1.334 connected to a
local build, Codex was not tried):
what it does and how to connect is in [hibox-mcp.md](hibox-mcp.md). This page stays as the
reasoning behind it.

## Goal

Let the coding agents that already send their model requests through HiBox (Claude Code,
Codex) also *ask HiBox about itself*: which accounts have quota left, whether a model can be
served right now, what needs the owner's attention. Today that takes opening the dashboard.

HiBox answers on one new endpoint, `POST /mcp`, as a Model Context Protocol server with a
handful of read-only tools.

**Not in this version:** tools that change anything (clear an error, switch an account off,
sign in), resources, prompts, subscriptions, and MCP's OAuth authorization. A client key in
an `Authorization` header is the whole of the sign-in.

## What is already there

- `GET /v1/fusebox/status` (`fusebox_status` in `src/server.rs`): pool-level quota, account
  counts and next resets for whoever holds a client key, with no account id, label, email or
  key in it. It is the first tool's data, and the precedent for what a client key may see.
- `status_auth` in `src/server.rs`: accepts a client key, applies a named client's expiry
  and address list, and counts as no request (no rate, budget or usage). The MCP endpoint
  authenticates the same way.
- Data behind the dashboard, to reuse rather than rebuild: `Account::snapshot`
  (`src/accounts.rs`), `push::current_pools` and `push::listed_faults` (`src/push/mod.rs`),
  `route_order`, the `/v1/models` listing with each client's model allowlist, and the
  per-client usage behind `/api/clients/usage`.

## The protocol, as of today

The current MCP revision is **2026-07-28**, and it changed the shape of the protocol.
Read from the specification on 2026-12-10:

- **Stateless.** The `initialize` handshake, sessions and `Mcp-Session-Id` are gone. Every
  request carries its protocol version and client capabilities in
  `_meta["io.modelcontextprotocol/protocolVersion"]` and friends.
- **`server/discover`** is a required method: supported versions, capabilities, identity.
- **Streamable HTTP**: every message is a `POST` to one endpoint. A request is answered with
  `application/json` or an SSE stream; a notification with `202` and no body. The client
  mirrors metadata into headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`), and the
  server rejects a mismatch with the body.
- Every result carries `resultType` (`"complete"` here).
- An unsupported version is JSON-RPC error `-32022` naming the versions that are supported.
- The server MUST validate `Origin`.
- `ping`, the `GET` stream and SSE resumption are removed.

Clients in use may still speak an older revision (2025-03-26 to 2025-11-25), which begins
with `initialize`. The specification calls a server that answers both a **dual-era**
server, and says it works with every kind of client. HiBox will be one.

## Design

### Endpoint and sign-in

- `POST /mcp` on the port everything else uses. Other methods get `405`.
- Off unless `config.yaml` turns it on:

  ```yaml
  mcp:
    enabled: true
    account-details: [desktop, laptop]   # named clients that may see accounts by name
  ```

- A client key signs in, as on `/v1/fusebox/status`. A collector key (`fbxc_`) never does.
  With no clients configured and a loopback bind it is open, as the rest of the proxy is.
- A request with an `Origin` header that is not HiBox's own host is refused with `403`.
  Agents send none; a web page that tries does.
- Body limit 64 KB. Calls count as no model request. A fixed window of 120 calls a minute
  per key, answered with `429` beyond it.

### Two levels of detail

| Level | Who | Sees |
|---|---|---|
| Pool | any client key | counts, pooled quota, resets, model availability, its own usage |
| Accounts | a named client listed in `account-details` | each account's label, plan, state, error text and the link to fix it |

Never, at either level: tokens, keys, refresh tokens, credential file paths. The management
key is not accepted here: it can change configuration and add accounts, and has no place in
an agent's settings.

### Messages

Always answered with `application/json`; no tool runs long enough to stream.

| Method | Era | Answer |
|---|---|---|
| `server/discover` | modern | supported versions, `capabilities: {tools: {}}`, server name and version |
| `initialize` | legacy | the negotiated legacy version, the same capabilities and identity |
| `notifications/initialized`, any notification | both | `202`, no body |
| `ping` | legacy | `{}` |
| `tools/list` | both | the tools this key's level may call |
| `tools/call` | both | the tool's result |
| anything else | both | `-32601` method not found |

Errors: `-32700` unparsable body, `-32600` not a JSON-RPC request, `-32602` unknown tool or
arguments that do not fit its schema, `-32022` unsupported version. A tool that runs and
fails answers a normal result with `isError: true`.

Modern requests are checked for the version in `_meta` and for headers that agree with the
body. Legacy requests are served without a session: nothing here needs one.

### Tools

All read-only (`annotations.readOnlyHint: true`), each with an `outputSchema`; the result
carries `structuredContent` and the same JSON as text for clients that read only text.

| Tool | Level | Arguments | Answers |
|---|---|---|---|
| `hibox_status` | Pool | none | accounts ready, paused, held and off; per provider the pooled quota and next reset |
| `hibox_models` | Pool | `model` (optional) | the models this key may use; for each, whether it can be served now, by how many accounts, and when it is back if not |
| `hibox_my_usage` | Pool | none | this key's requests, tokens and estimated spend today and this month, beside its limits |
| `hibox_accounts` | Accounts | `provider` (optional) | each account: label, plan, ready or why not, quota windows, error text, verification link |
| `hibox_problems` | Accounts | none | what needs the owner: an account to verify, a token refused, a full disk |

`hibox_models` takes an optional `model` instead of being two tools: one description covers
both "what can I use" and "can I use this one".

## Where the code goes

Fork-only files, so merges from upstream stay small:

- `src/mcp/mod.rs`: the handler, sign-in and level, the JSON-RPC envelope, both eras.
- `src/mcp/tools.rs`: tool definitions, schemas and the five handlers.
- `src/mcp/tests.rs`.
- `docs/hibox-mcp.md`: how to turn it on and connect each client.

Touches to upstream files, each a few lines:

- `src/main.rs`: `mod mcp;`.
- `src/server.rs`: one `.merge(...)` for the route; move the body of `fusebox_status` into
  `pub(crate) fn pool_status(app) -> Value` so the endpoint and the tool share it.
- `src/config.rs`: the `mcp` block, default off.

## Steps

Each step ends with its tests passing: `scripts\cargo-win.cmd test --locked mcp::`.

1. **Skeleton.** Config block, route, sign-in with the two levels, the `Origin` check, body
   limit, JSON-RPC parsing and the error codes. Tests: off by default; each kind of key;
   a foreign `Origin`; a malformed body; a notification.
2. **Both eras.** `server/discover`, version check, header and body agreement, `-32022`;
   `initialize`, `notifications/initialized`, `ping`. Tests: one table of client eras
   against what the specification says a dual-era server does.
3. **Pool tools.** Extract `pool_status`; `hibox_status`, `hibox_models`, `hibox_my_usage`.
   Tests on a fixture pool (as `src/routing_tests.rs` builds one): a paused account, a held
   one, a client's model allowlist, another client's usage staying out of view.
4. **Account tools.** `hibox_accounts`, `hibox_problems`. Tests: a pool-level key is not
   offered them in `tools/list` and is refused on `tools/call`; no token or key ever appears
   in any output, checked by scanning every tool's result for the fixture's secrets.
5. **Real clients.** Run the build locally on another port and connect Claude Code and
   Codex. Fix what they disagree with. This is where the open questions below close.
6. **Ship.** `docs/hibox-mcp.md`; CI on the three systems; merge into `kiro`; release
   `0.18.0-hibox.3`; turn `mcp` on in the Fly config; redeploy; call each tool once there.

Rough size: 700 lines of Rust and 400 of tests.

## Connecting the clients

To be confirmed in step 5.

Claude Code:

```
claude mcp add --transport http hibox https://hibox-hiepnhoc.fly.dev/mcp --header "Authorization: Bearer <client key>"
```

Codex, in `~/.codex/config.toml`, reusing the variable the model provider already reads:

```toml
[mcp_servers.hibox]
url = "https://hibox-hiepnhoc.fly.dev/mcp"
bearer_token_env_var = "FUSEBOX_KEY"
```

## Open questions

- Which protocol revision Claude Code and Codex send today. The design serves both eras, so
  the answer changes no code, only which path gets exercised first.
- Codex's exact keys for a remote MCP server with a bearer token.
- Whether a client shows `structuredContent`, the text, or both. If only text, the text must
  read well by itself.

## Later, not now

- Tools that act (clear an error, pause an account), behind their own switch and a list of
  clients allowed to use them.
- A setup snippet for MCP beside the others in a client's **Set it up** on Clients in the dashboard.
- `subscriptions/listen`, so a client hears when an account comes back.
