# HiBox: one address for every account

HiBox holds your sign-ins (Claude, ChatGPT, Antigravity, Kiro, muse.ai) and your API keys
(DeepSeek and anything else that speaks OpenAI's API), and serves all their models from one
address with one key per machine. This page is the short way through: connect a tool, add a
provider, check what happened. The details are in the pages it links to.

`<host>` below is where HiBox runs: `http://127.0.0.1:8317` on your own machine, or the
`https://…fly.dev` address of the hosted one.

## A key for each machine

**Clients → Add a client** in the dashboard: name a client (`desktop`, `laptop`), copy its key.
Use one per machine, so Activity shows which machine sent what, and a lost key is
replaced without touching the others. Limits per key (models, requests a minute, tokens a
day, dollars a month) are in [configuration](configuration.md).

The management key opens the dashboard and changes settings. It goes in no tool.

## Connect a tool

The client's panel (**Set it up**) writes each of these with your key and model filled in. By hand:

| Tool | Settings |
|---|---|
| Claude Code | `ANTHROPIC_BASE_URL=<host>`, `ANTHROPIC_AUTH_TOKEN=<key>`; `ANTHROPIC_MODEL=<model>` to pick any model, not only Claude's |
| Codex | `~/.codex/config.toml`: `model_provider = "fusebox"` and a `[model_providers.fusebox]` table with `base_url = "<host>/v1"`, `wire_api = "responses"`, `env_key = "FUSEBOX_KEY"` |
| Gemini CLI | `GOOGLE_GEMINI_BASE_URL=<host>`, `GEMINI_API_KEY=<key>` |
| Aider | `OPENAI_API_BASE=<host>/v1`, `OPENAI_API_KEY=<key>`, `--model openai/<model>` |
| Cursor, Cline, Continue, Zed, OpenCode, an SDK | an OpenAI base URL of `<host>/v1` and the key |

Any model works in any tool: HiBox translates between the OpenAI, Anthropic and Gemini
formats. The full examples and the endpoint list are in [api.md](api.md).

Agents can also ask HiBox about quota, models and failed requests as tool calls: see
[HiBox as an MCP server](hibox-mcp.md). [HiBox for the agent itself](hibox-agents.md) adds
that to each tool, and to Claude Code as a plugin in one line.

## Add a provider

Sign-ins: **Home → Connect an account** in the dashboard, or `fusebox login <provider>` on
the machine itself. Add as many accounts of one provider as you have; they are pooled.

| Provider | How it signs in | Models |
|---|---|---|
| Claude | OAuth with a Pro or Max subscription, or an API key | `claude-*` |
| Codex / ChatGPT | OAuth with a Plus, Pro or Team subscription, or an OpenAI key | `gpt-*`, `codex-*`, `gpt-image-*` |
| Antigravity | Google OAuth | Gemini and Claude models, e.g. `gemini-4-neon-high` |
| Kiro | AWS Builder ID (a code to confirm), or IAM Identity Center with `--start-url` and `--region` | the Claude and other models the Kiro profile offers |
| muse.ai | a token pasted from the muse.ai page (the dashboard shows how) | `muse-chat`, `muse-image`, `muse-video` |
| DeepSeek and other OpenAI-compatible servers | an API key in `config.yaml` | the ones you list |

DeepSeek, as an example of the last row:

```yaml
openai-compatibility:
  - name: deepseek
    base-url: "https://api.deepseek.com/v1"
    api-keys: ["sk-..."]
    models:
      - name: "deepseek-chat"
      - name: "deepseek-reasoner"
```

Such servers get `developer` messages as `system`, since most of them refuse the newer role.

When two providers have the same model, the vendor's own accounts answer first. To choose,
prefix the model: `antigravity/claude-sonnet-5-5`, `kiro/claude-sonnet-5-5`.

## See which models you have

```sh
curl <host>/v1/models -H "authorization: Bearer <key>"
```

The **Models** page shows the same list by provider, with context size and what each model
takes in and gives out. `hibox_models` over MCP adds whether a model can be served right now.

The list holds only models some account can serve: when every account for a model waits on
you (a sign-in to renew, or the provider holding the account out), the model leaves
`/v1/models` and is crossed out on the Models page until you deal with the account. A tool
that reads the list then never picks a name that can only fail. **Refresh model lists** on
the Models page asks Claude, Codex, Antigravity and Kiro accounts for their lists now; they
also do so by themselves every 6 hours. Tools that cache the list (Cline, Roo, OpenCode,
Continue) need their own refresh button pressed afterwards.

Each tool asks for the list its own way, and HiBox answers each:

| Tool | Asks | Gets |
|---|---|---|
| OpenAI SDKs, Cursor, Continue, Cline and Roo Code as "OpenAI compatible" | `GET /v1/models` | ids, context and output size |
| Claude Code, with `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` | `GET /v1/models?limit=1000` | the same list; Claude Code keeps only ids with `claude` or `anthropic` in them |
| Codex | `GET /v1/models?client_version=…` | Codex's own catalog |
| Gemini CLI | `GET /v1beta/models` | Gemini's format |
| Cline, Roo Code, Kilo Code, OpenCode's LiteLLM plugin, set up as **LiteLLM** | `GET /v1/model/info` | each model with context size, output size, price per token, images and tools yes or no |
| Any of them, to check one id | `GET /v1/models/<id>` | that model, or `404` with `model_not_found` |

For the LiteLLM setup give the tool `<host>/v1` as base URL and a client key. HiBox takes the
paths these tools build from it (`/v1/model/info`, `/model/info`, `/v1/v1/model/info`) and the
`x-litellm-api-key` header Cline sends. Prices are the list prices Activity counts with; a
model without a known price has none, and a model group has none. A key with a `models` list
sees only the models it may use, on every one of these.

**Add all** in the model picker (**Add an API key**, and **Fetch models** in a key's panel under
**Sign-in and details**) takes every
model the server listed, or every one the filter shows; **Remove all** takes them out again.

One name for several models, each taking over when the one before it is out:

```yaml
model-groups:
  code: [claude-opus-5-5, gpt-6-astra, gemini-4-neon-high]
```

## Make an image

```sh
curl <host>/v1/images/generations -H "authorization: Bearer <key>" -H "content-type: application/json" \
  -d '{"model": "gpt-image-2", "prompt": "a lighthouse at night", "size": "1536x1024"}'
```

`gpt-image-*` runs on a ChatGPT account, `muse-image` on muse.ai, Gemini image models on
Antigravity. Image models also answer in chat, with the picture as an image part.

A free ChatGPT account makes no images: OpenAI refuses the image tool there. HiBox asks such an
account only when no other account can make the picture, and passes a refused one to the next account.

## Check requests and quota

| To see | Look at |
|---|---|
| Each request: model, account, tokens, time, error, every attempt | **Activity → Requests** in the dashboard |
| Quota left per account and when it resets | **Home**; open an account for all its limits |
| Tokens and estimated cost by day, model, client | **Activity → Cost and speed** |
| One line for a status bar | `GET <host>/v1/fusebox/status?format=line` with a client key |
| The same from inside an agent | the MCP tools `hibox_status`, `hibox_my_usage`, `hibox_accounts`, `hibox_problems` |

## How requests are spread

- A coding session stays on the account it started on, so the provider's prompt cache keeps
  working. It moves only when that account runs out or is switched off.
- A new session goes to the account `routing` picks: `least-used` (most quota left, the
  default), `smart-quota` (the account whose weekly limit renews first, so nothing expires
  unused), `round-robin` or `fill-first`.
- An account's **priority** (First, Normal, Last) comes before the strategy: lower ones are
  used only when the higher ones can't answer.

## When a request fails

- A rate limit or an error from one account moves the request to the next, up to
  `request-retry` accounts (3 by default). The client sees nothing.
- An overload at the provider (Anthropic's 529, ChatGPT's "servers are currently
  overloaded") is asked again on the same account after 1, 2, 4, 8 and 15 seconds.
- When nothing can answer, the error says why: a 429 with the time the next account is back
  for a limit, a 503 naming the cause when accounts wait for a sign-in or are switched off, a
  404 only for a model no account has.

All of it, with the reasons, is in [routing](routing.md).

## When a sign-in runs out

Tokens are renewed by themselves. When a provider refuses one for good, the account sits out
and the dashboard (and a notification, if turned on) says to sign in again: on **Home**, open
the account, **Fix a problem**, sign in again. Nothing else needs changing; its sessions and settings stay.
