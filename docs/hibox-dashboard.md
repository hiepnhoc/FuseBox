# The HiBox dashboard: name, languages, clients

What HiBox changes in the dashboard that Fusebox ships. The pages themselves (Home, Clients,
Models, Activity and Settings) are described in [the dashboard](dashboard.md).

## Where HiBox's parts are

| What | Where |
|---|---|
| A client's limits, and **Record content** | **Clients**, open a client, **More limits** |
| How a tool adds the MCP tools | **Clients**, open a client, **Set it up**, **Tools for the agent (MCP)** |
| What part of the input came from a cache | **Activity → Cost and speed** |
| Prices from models.dev | **Activity → Cost and speed**, **Open usage history**, **Prices** |
| Recorded content | **Activity → Requests**, **Recorded content** |
| The AI agents running on this machine | **Activity → Processes** (`#/processes`) |
| Try a model on one account; make an image or a video | **Models**, open a model, **Try it** |
| Ask the accounts for their model lists now | **Models**, **Refresh model lists** |
| Sign in to Kiro or muse.ai | **Home**, **Connect an account** |
| The models of an API key's server (**Fetch models**) | **Add an API key**, and the key's panel under **Sign-in and details** |
| The MCP endpoint on or off | **Settings**, **Access**, **Tools for agents (MCP)** |
| A client's new conversation starts where its cache is | **Settings**, **Advanced**, **Sharing work, in detail** |
| The language | **Settings**, **Look**, **Language** |

An account has no page of its own: it is on **Home** and opens in the panel at the side.

## The name

The dashboard says HiBox wherever a person reads the name. The sources still say Fusebox, so a
merge from upstream stays clean: the name is put right when a text goes onto the page
(`ui/i18n.js`, in every language, English too).

Names a program reads are not touched: `FUSEBOX_KEY`, the `x-fusebox-*` headers, paths such as
`/v1/fusebox/status`, and anything shown as code.

## Languages

English, Vietnamese and Chinese. The dashboard takes the first of the browser's languages it
knows, and English otherwise. To pick one yourself, go to **Settings**, **Look**, **Language**
(English, Tiếng Việt or 中文), or open **Find anything** (<kbd>Ctrl K</kbd> or <kbd>/</kbd>) and
choose **Language: …**. The choice is kept in that browser.

Words that everyone says in English stay English in Vietnamese: client, key, request, token,
model, quota, proxy. A text without a translation is shown in English.

### Adding a language

1. Copy `ui/i18n-vi.js` to `ui/i18n-<code>.js` and translate it. `strings` are whole texts,
   `patterns` are texts with a name or a number in them.
2. Name it in `ui/i18n.js` (`LANGS`, `DICTS`, `HTML_LANG` and the browser-language test) and in
   `build.rs` (the asset list, before `i18n.js`) and `src/server/assets.rs` (the test that each
   dictionary's address carries its version).
3. `tests/ui-i18n.test.cjs` checks that Vietnamese has every string and pattern Chinese has; add
   the same check for the new one.

## Activity: how much came from the cache

Providers read a prompt they saw a moment ago from a cache, which is faster and costs less.
**Activity → Cost and speed** shows what part of the input came that way, as **From cache**:

- In **Tokens and calls**, beside the totals: the whole range, after the filters.
- A column of the table under those totals (by model, client, account, provider or entrypoint)
  and of **Clients and the models they used**. Hover it for the token counts.

The share is the tokens read from a cache out of all input: new, read and written. **0%** means the
provider answered and nothing was read. **—** means it does not say: Kiro and muse.ai never do, and
some compatible providers don't. Kiro's and muse.ai's tokens stay out of the share of a client that
also uses others, so they don't pull it down.

An agent reads the same for its own key's recent requests: `recent.cache` in the MCP tool
`hibox_my_usage` and in `GET /v1/hibox/usage`.

## Clients

- **A bar for each limit.** Each limit of a client is a line, in the list and in the client's
  panel: what is used, a bar, the percentage, and when it is whole again. Amber past the warning
  level, red when spent.
- **Find and order.** From six named clients on, the list has a search field (name or id) and an
  order: as configured, by name, closest to a limit, or last used.
- **More limits.** Open a client; **More limits** in its panel edits the list of limits, how many
  requests may run at once, and an extra for now. Before, these could only be written in
  `config.yaml`.
- **Set it up.** The same panel shows how to set up each tool. **Tools for the agent (MCP)** under
  a tool's settings is how that tool adds [the MCP tools](hibox-agents.md).

### What to write under More limits

**Limits**: one limit on each line. All of them apply.

```
$2 every 5h
$20 every week
5M tokens every day
300 requests every month
$5 every day on claude-opus-*, gpt-6-*
```

- An amount: dollars (`$2`), tokens (`5M tokens`, `200K tokens`) or requests (`300 requests`).
- A period: `every 5h` (1h to 168h), `every day`, `every week` or `every month`.
- `on …` at the end counts only those models.
- `none` gives the client no limits at all, not even the default ones. An empty field means the
  default limits apply.

**Requests at once**: a number; `0` takes the client out of the default; empty means the default.

**Extra for now**: `$10 until 2026-12-31` (or `2M tokens until …`, `100 requests until …`). It is
added to each limit counted in that unit, until the end of that day.

What each setting does is in [client limits](hibox-client-limits.md).

## Recorded content

On **Clients**, open a client, then **More limits**, **Record content**. It keeps what that
client asks and is answered; its line in the list then says **Content recorded**. On
**Activity → Requests**, the switch **Live | Saved history | Recorded content** shows the
records, newest first, for one client or all, and deletes them after a yes. Off for every client
until you switch it on. See [Recording what a client asks](hibox-content-log.md).

## Settings → Access: tools for agents

**Tools for agents (MCP)** turns the MCP endpoint (`/mcp`) on and off, without a restart. Which
clients may see accounts by name (`account-details`) is still set in `config.yaml` (**Settings**,
**Advanced**, **Settings file** edits it as text); the switch keeps it. See
[the MCP tools](hibox-mcp.md).
