# HiBox for the agent itself

A coding agent that sends its model requests through HiBox can also ask HiBox about itself:
which models it can serve right now, how much of this key's limits is left, why a request
failed. That is the MCP endpoint ([hibox-mcp.md](hibox-mcp.md)). This page is how to add it
to each tool, and the Claude Code plugin that adds it in one line.

The endpoint is off until `config.yaml` has `mcp: { enabled: true }`.

The dashboard writes all of this with your address filled in: on **Clients**, open a client,
**Set it up**, pick the tool, then **Tools for the agent (MCP)** under the model settings.

## Claude Code: the plugin

```sh
claude plugin install hibox --marketplace hiepnhoc/FuseBox#kiro \
  --config url=https://<host> --config key=<client key>
```

Leave the two `--config` options out and Claude Code asks for them. Inside a session the
same is `/plugin install hibox --marketplace hiepnhoc/FuseBox#kiro`.

It brings three things:

| | |
|---|---|
| The tools | `hibox_status`, `hibox_models`, `hibox_my_usage`, and for keys listed in `account-details` also `hibox_accounts` and `hibox_problems` |
| A skill, `hibox` | Tells the agent which tool to call when a request fails with 429 or 503, before long or parallel work and when picking a model id, and how to read each kind of refusal |
| A command, `/hibox:status` | Six lines: can HiBox serve, pooled quota over half used, each limit of this key, the last error |

The address is given with no path and no slash at the end. The key is a client key from
**Clients** in the dashboard, never the management key. Claude Code keeps it with its other secrets;
no file of the plugin holds it. The plugin talks to your HiBox and to nothing else.

The plugin lives in `plugins/hibox`; `.claude-plugin/marketplace.json` at the top of the
repository lists it. To try a change before it is pushed, give `--marketplace` the path of
your checkout.

The plugin carries no version number of its own, so Claude Code goes by the commit:
`claude plugin update hibox` brings what the branch has now, `claude plugin configure hibox`
changes the address or the key, `claude plugin uninstall hibox` removes it.

Without the plugin, the tools alone:

```sh
claude mcp add --transport http --scope user hibox https://<host>/mcp \
  --header "Authorization: Bearer <client key>"
```

## The other tools

Where a tool can read the key from a variable, its file names the variable and the key stays
out of the file. Set `HIBOX_KEY` to the client key first.

| Tool | Where | What |
|---|---|---|
| Codex | a command | `codex mcp add hibox --url https://<host>/mcp --bearer-token-env-var FUSEBOX_KEY` |
| OpenCode | `opencode.json` | `"mcp": { "servers": { "hibox": { "type": "remote", "url": "https://<host>/mcp", "oauth": false, "headers": { "Authorization": "Bearer {env:HIBOX_KEY}" } } } }` |
| Gemini CLI | `~/.gemini/settings.json` | `"mcpServers": { "hibox": { "httpUrl": "https://<host>/mcp", "headers": { "Authorization": "Bearer $HIBOX_KEY" } } }` |
| Cursor | `~/.cursor/mcp.json` | `"mcpServers": { "hibox": { "url": "https://<host>/mcp", "headers": { "Authorization": "Bearer ${env:HIBOX_KEY}" } } }` |
| Cline | its MCP settings | `"mcpServers": { "hibox": { "type": "streamableHttp", "url": "https://<host>/mcp", "headers": { "Authorization": "Bearer ${env:HIBOX_KEY}" } } }` |
| Roo Code | `mcp_settings.json` | as Cline, with `"type": "streamable-http"` |
| Zed | `settings.json` | `"context_servers": { "hibox": { "url": "https://<host>/mcp", "headers": { "Authorization": "Bearer <client key>" } } }` |

Codex uses `FUSEBOX_KEY`, the variable its model provider already reads. Zed reads no
variable in a header, so its file holds the key. An OpenCode configuration from before
`mcp.servers` takes the server straight under `"mcp"`.

For Cursor the dashboard also gives an **Add to Cursor** link. It carries the address and
the variable's name, never the key.

## The skill in other agents

The skill is one file, `plugins/hibox/skills/hibox/SKILL.md`, in the format Codex and Gemini
CLI also read. Copy its folder to `~/.agents/skills/hibox` and both find it.

## What was tried

| | |
|---|---|
| Tried | `claude plugin validate` on the plugin and on the marketplace file (Claude Code 2.1.334). The one-line install, from a checkout and from GitHub by `owner/repo#branch`, with both `--config` options, into an empty settings folder: Claude Code listed the skill and the command, and its MCP check called `POST <address>/mcp` with `Authorization: Bearer <key>`. The address was a listener on the same machine and the key a made-up one, so not yet against a running HiBox. |
| Taken from each tool's documentation or source on 2026-12-25, not run | The Codex, OpenCode, Gemini CLI, Cursor, Cline, Roo Code and Zed entries, the Cursor link, and the skill folder for Codex and Gemini CLI. |

The tests are `tests/hibox-plugin.test.cjs` (the plugin's files agree with each other and
with the tools the server has) and `tests/ui-mcp-setup.test.cjs` (what the dashboard writes
for each tool).
