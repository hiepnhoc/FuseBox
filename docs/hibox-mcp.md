# HiBox as an MCP server

Claude Code and Codex already send their model requests through HiBox. With this they can
also ask HiBox about itself: which models can be served right now, how much quota is left,
why a request failed, which account needs you. It is one endpoint, `POST /mcp`, with five
tools that only read.

The plan this was built from is [hibox-mcp-plan.md](hibox-mcp-plan.md).

## Turn it on

It is off until `config.yaml` says otherwise:

```yaml
mcp:
  enabled: true
  account-details: [desktop, laptop]
```

`account-details` lists the named clients (by id, as on **Clients**) that may see
accounts by name. Leave it out and every key sees pooled numbers only. `["*"]` gives every
key that signs in the account tools.

The setting is read without a restart. In the dashboard, **Settings**, **Access** has the
switch **Tools for agents (MCP)** for `enabled`; `account-details` goes in **Settings**,
**Advanced**, **Settings file**.
The management API takes it as a change to the settings, with the revision it last gave:

```sh
curl https://<host>/api/config/settings -H "authorization: Bearer <management key>"   # "revision": "..."
curl -X PATCH https://<host>/api/config/settings \
  -H "authorization: Bearer <management key>" -H "content-type: application/json" \
  -d '{"revision": "<revision>", "changes": {"mcp": {"enabled": true, "account-details": ["desktop", "laptop"]}}}'
```

Add `"dry_run": true` to see the file before and after without saving it.

## Who may call it

A client key, the same one the agent already uses for `/v1`. The call counts as no model
request: no rate, budget or usage is charged to the key. A named client's expiry date and
address list still apply.

Never accepted: the management key (it changes settings and accounts, and has no place in
an agent's configuration) and collector keys.

Each key gets 120 calls a minute. A request with an `Origin` header that is not HiBox's own
host is refused, so a web page elsewhere cannot use the endpoint.

## The tools

| Tool | Who | Arguments | Answers |
|---|---|---|---|
| `hibox_status` | any key | none | accounts ready, paused, waiting on you and switched off; per provider the pooled quota and the next reset |
| `hibox_models` | any key | `model` (optional) | the models this key may use; for each, whether it can be served now, by how many accounts, why not, and when it is back |
| `hibox_my_usage` | any key | none | this key's tokens today and estimated spend this month beside its limits; whether the owner records what it asks (`content_recorded`, only when so: see [hibox-content-log.md](hibox-content-log.md)); how many of its model requests are in flight right now (`running`, whatever its limits; other keys' are not in it); its recent requests, how much of their input came from the prompt cache (`recent.cache`, whole and for each model; Kiro and muse.ai do not say and are left out), how fast the answered ones were (`recent.speed`: first word, whole answer and HiBox's own part, as p50 and p95 in milliseconds, whole and for each model), and the errors of those that failed |
| `hibox_accounts` | keys in `account-details` | `provider` (optional) | each account: name, provider, plan, state, pauses, quota windows, last error, the page where a held account is verified |
| `hibox_problems` | keys in `account-details` | none | what needs you, worst first: an account to verify (with the page for it), a token refused, quota running out early, a full disk |

No tool returns a token, a key or a credential file's path, at either level. The first three
name no account at all.

A key that is not listed for the account tools is not offered them, and a call to one is
answered "Unknown tool".

`hibox_models` marks models that make media: `output` lists `image` or `video` for those.

## Connect Claude Code

The plugin adds the tools, a skill that says when to call them and `/hibox:status`, in one
line. It and the other tools (OpenCode, Gemini CLI, Cursor, Cline, Roo Code, Zed) are in
[hibox-agents.md](hibox-agents.md):

```sh
claude plugin install hibox --marketplace hiepnhoc/FuseBox#kiro
```

The tools alone:

```sh
claude mcp add --transport http --scope user hibox https://<host>/mcp \
  --header "Authorization: Bearer <client key>"
```

Then `/mcp` inside Claude Code shows `hibox` as connected with its tools. The key can be the
plain one or the gateway form the dashboard gives Claude Code; both sign in.

In a shared `.mcp.json`, keep the key out of the file. Claude Code reads
`ANTHROPIC_AUTH_TOKEN` as empty in a server's headers, so put the key in a variable of
another name:

```json
{
  "mcpServers": {
    "hibox": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer ${HIBOX_KEY}" }
    }
  }
}
```

## Connect Codex

In `~/.codex/config.toml`, with the variable the model provider already reads:

```toml
[mcp_servers.hibox]
url = "https://<host>/mcp"
bearer_token_env_var = "FUSEBOX_KEY"
```

The same as a command: `codex mcp add hibox --url https://<host>/mcp --bearer-token-env-var FUSEBOX_KEY`.

## Try it by hand

```sh
curl https://<host>/mcp -H "authorization: Bearer <client key>" -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hibox_status"}}'
```

## The protocol

The server answers both eras of MCP on the one endpoint, which the specification calls a
dual-era server:

- **2026-07-28**, the stateless revision. Every request carries its version in
  `params._meta["io.modelcontextprotocol/protocolVersion"]`, mirrored in the
  `MCP-Protocol-Version`, `Mcp-Method` and (for a tool call) `Mcp-Name` headers.
  `server/discover` lists the versions and capabilities. Headers that are missing or
  disagree with the body get `400` and error `-32020`; a version not served gets `400` and
  `-32022` with the versions that are; a method that does not exist gets `404` and `-32601`.
  Every result carries `resultType: "complete"`.
- **2025-11-25, 2025-06-18 and 2025-03-26**, which open with `initialize`. They are served
  without a session, since no tool needs one: no `Mcp-Session-Id` is given, `GET` and
  `DELETE` get `405`.

Answers are always `application/json`; no tool runs long enough to stream. A notification
gets `202` and no body. A tool that ran and has nothing good to say (a model that is not in
the key's list, an unknown provider) answers a result with `isError: true`, which the model
reads and can put right; only a call that names no tool is a protocol error (`-32602`).

Each tool has an `outputSchema`. Its result comes as `structuredContent` and as the same
JSON in a text block. Fields without a value are left out, never `null`.

## Not in this version

Tools that change anything (clear an error, switch an account off, sign in), resources,
prompts, `subscriptions/listen` and MCP's OAuth authorization.

## Code and tests

`src/mcp/mod.rs` (sign-in, the two eras, JSON-RPC), `src/mcp/tools.rs` (the tools),
`src/mcp/tests.rs`. Run them with `scripts\cargo-win.cmd test --locked mcp::`.
