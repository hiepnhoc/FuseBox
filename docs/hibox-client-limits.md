# Client limits in HiBox

HiBox counts a named client's limits as [Configuration](configuration.md) describes, with four
differences from Fusebox. Two settings control them:

```yaml
client-limits:
  timezone: Asia/Ho_Chi_Minh   # where a day and a month start; unset = the server's zone
  strict: false                # true = Fusebox's behaviour, below
allow-query-key: true          # false = refuse a client key in the URL (?key=)
```

## A gap in the accounting no longer closes a key

Fusebox refuses a key with `usd-per-month` once one of its requests has no known price, until the
month ends or the price is added. It does the same until midnight to a key with `tokens-per-day`
when a provider reports no token count. Providers without list prices (Kiro, muse.ai) trigger this
on their first request.

HiBox keeps the key open. Such a request counts as nothing, the dashboard shows "Budget not exact"
with how many there were, and `GET /api/clients/usage` still reports `unpriced_month` and
`unknown_tokens_today`. The real use is then higher than the figure shown. To count those requests,
give their models a price in `usage.pricing-overrides`.

Set `client-limits.strict: true` for Fusebox's behaviour. Either way a key is still refused with
`503` while the usage database is off, unavailable or more than 90 seconds behind.

## Days and months start in the zone you name

Without `client-limits.timezone` a day starts at the server's midnight. A server in UTC resets a
daily limit at 07:00 in Vietnam. With a zone (an IANA name such as `Asia/Ho_Chi_Minh`), daily
tokens, the monthly budget, `GET /v1/usage/me` and a key's `expires` date all follow it. The zone
data is built in; the server needs no `tzdata`. A name the database doesn't have stops the config
from loading. After a change, budget keys answer `503` for up to 30 seconds while the totals are
counted again from the new midnight.

## A spent budget is not a rate limit

Both answer `429`, and clients treated them alike: they waited and tried again, for nothing.

| | Too fast (`requests-per-minute`) | Budget spent (day or month) |
|---|---|---|
| `Retry-After` | seconds, at most 60 | not sent |
| `x-should-retry` | not sent | `false` (the OpenAI and Anthropic SDKs stop retrying) |
| OpenAI-style body | `rate_limit_exceeded` | `usage_limit_reached`, with `resets_at` (Unix seconds) and `resets_in_seconds` |
| Claude-style body | `rate_limit_error` | `rate_limit_error`; the message says when it resets |

The message names the reset: `this key used its 5000000 tokens for today; it resets at midnight
(2026-12-25 00:00, Asia/Ho_Chi_Minh)`.

## Keys in the URL

A key in the URL (`/v1/models?key=...`) ends up in proxy logs and browser history. Gemini's older
clients send it that way, so it still works by default. `allow-query-key: false` refuses it with
`401`; a key in a header (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`) always works.
The MCP endpoint (`/mcp`) takes a key from a header only, whatever this setting says.

## A list of limits for each client

Beside the three older limits, a named client takes a `limits` list. Every line applies at once; a
request is let in only when none is spent.

```yaml
named-clients:
  - id: bao
    label: Bao
    key: ...
    limits:
      - { usd: 2, every: 5h }                              # rolls: the last five hours
      - { usd: 20, every: week }                           # Monday to Sunday
      - { tokens: 5000000, every: day }
      - { requests: 500, every: day }
      - { usd: 5, every: day, models: ["claude-opus-*"] }  # only these models
    max-parallel: 2                                        # requests running at once
    boost: { usd: 10, until: 2026-12-31 }                  # more, through that day
```

A line names one of:

- `usd`: estimated spend at API list prices.
- `tokens`: input, cache-write and output tokens. Cache reads are not counted.
- `requests`: requests that were answered or used tokens. One that failed before any work is free.

`every` is `5h` (any number of hours from `1h` to `168h`), `day`, `week` or `month`. Hours roll:
the limit looks at the last five hours, whenever they started. Day, week and month follow the
calendar in `client-limits.timezone`; a week starts on Monday.

`models` narrows a line to the models that match (`*` is a wildcard). It decides on the model a
request asks for, after the key's `model-map`, and counts the model that answered.

`max-parallel` caps how many requests of the client run at the same moment. A streamed answer
counts until its last byte. WebSocket connections are not counted.

`boost` adds to the client's longest limit of that unit, for every model, through its last day.
With `2 usd every 5h` and `20 usd every week`, a boost of 10 makes the week 30 and leaves the
five hours at 2. Each week gets the extra 10 until the boost ends.

### Defaults

```yaml
client-limits:
  defaults:
    limits:
      - { usd: 20, every: week }
    max-parallel: 4
  warn-at: [50, 80]
  unpriced-usd-per-million: 5
```

- `defaults` apply to a client that names no `limits` or no `max-parallel`. `limits: []` and
  `max-parallel: 0` opt a client out.
- `warn-at`: past these percentages a limit is shown in amber on the dashboard, and the log gets
  one line when it is crossed and one when the limit is spent. Unset: 80.
- `unpriced-usd-per-million`: what a `usd` line counts for a request without a known price, per
  million of its tokens. Unset, such a request counts as nothing. The dashboard says how many
  there were. `strict` does not apply to `limits` lines: they never close a key over a gap.

### What a client hears

| | Limit spent | Too many at once |
|---|---|---|
| Status | `429` | `429` |
| `Retry-After` | not sent | `1` |
| `x-should-retry` | `false` | not sent |
| OpenAI-style body | `usage_limit_reached`, with `resets_at` and `resets_in_seconds` | `rate_limit_exceeded` |

The message says what was used and when it resets: `this key used $2.31 of its $2.00 in 5 hours;
it resets at 2026-12-24 15:30 (Asia/Ho_Chi_Minh)`. For a rolling limit that is when enough old use
has left the window. When several limits are spent, the one that takes longest to come back is told.

A line with `models` is checked once the request's model is known, so it is answered by the
request handler. On the embeddings and media paths its answer is a plain `429` with the same message.

On Anthropic's API (`/v1/messages`) a spent limit also carries
`anthropic-ratelimit-unified-status: rejected`, `-representative-claim` and `-reset`. Claude Code
then says "You've hit your 5-hour limit · resets 2:30pm" in place of an API error, stops trying, and
can pick up again by itself after the reset. It acts on them only when the key is in the form the
dashboard offers for Claude Code. Claude Code has two names for a limit: HiBox uses the short one
(`five_hour`) for a limit that is whole again within a day and the weekly one (`seven_day`) for
the rest. The reset time is the true one either way.

### What every answer tells

A key with a `limits` list gets what is left of it on each answer, refused or not, so a tool can
show it or slow down before the limit. Only the lines for every model are told, not those with
`models`, and nothing is sent while the use is not known (the first seconds after a start).

| Header | On | Says |
|---|---|---|
| `x-hibox-quota` | every API | each line: `usd;w=5h;limit=2.00;used=1.31;reset=1798200000, tokens;w=day;limit=5000000;used=12000;reset=…` (`reset` is Unix seconds, left out for a limit not used yet) |
| `x-ratelimit-limit-requests`, `-remaining-requests`, `-reset-requests` and the same three for `-tokens` | OpenAI's (`/v1/chat/completions`, `/v1/responses`) | the fullest `requests` line and the fullest `tokens` line; the reset as OpenAI writes it (`6m0s`) |
| `anthropic-ratelimit-requests-limit`, `-remaining`, `-reset` and the same three for `tokens` | Anthropic's (`/v1/messages`) | the same two lines; the reset as a time (`2026-12-25T15:30:00Z`) |
| `anthropic-ratelimit-unified-5h-utilization`, `-5h-reset`, `-5h-status`, the same for `7d`, and `-unified-status`, `-representative-claim`, `-unified-reset` | Anthropic's | what Claude Code shows as its session and weekly limits: the fullest line of a day or less, and the fullest longer one. `allowed_warning` once a `warn-at` mark is passed |

A `usd` line has no header of OpenAI's or Anthropic's own, so it is in `x-hibox-quota` and, for
Claude Code, in the `unified` ones. Read with Claude Code 2.1 on 2026-12-25: it takes
`utilization` as a share from 0 to 1 and the reset as Unix seconds. Tried the same day with
Claude Code 2.1.358: with a key in the form the dashboard offers for Claude Code it read both
limits on every answer. With a plain key it ignored these headers.

### Where the numbers come from

HiBox keeps each client's use per model and quarter hour for the last 32 days. It reads it from the
usage database when it starts, adds new rows every 30 seconds, and counts a finished request at
once. So the limits survive a restart, and a burst can't run far past one. A rolling limit therefore
looks at up to 15 minutes more than its hours. When the price list changes everything is read
again, which is when a price added later starts to count.

This needs `usage.enabled` (the default) and `usage.retention-days` of 32 or more. While the usage
database is off, unavailable or more than 90 seconds behind, a key with a `limits` list is refused
with `503`, as a key with a budget is. That also holds for the first seconds after a start, and for
up to 30 seconds after the first `limits` list is added to a config that had none. A key without
limits is never held up.

### Reading the use

- Dashboard, Config, Clients: each line with what is used; red when spent, with the reset time.
- `GET /api/clients/usage` (management key): `windows` has each client's lines with `unit`, `every`,
  `limit`, `used`, `percent`, `reached`, `warn`, `resets_at`, `boost`, `unpriced` and `default`;
  `running` has the requests in flight under a `max-parallel`.
- MCP tool `hibox_my_usage` (the client's own key): the same lines, as `windows`. Its `running` is
  every model request of the key in flight, with or without a `max-parallel`.
- `GET /v1/hibox/usage` (the client's own key, in a header): the same reading as
  `hibox_my_usage`, for a script or a tool without MCP. `?format=line` answers one line of text
  for a status line: `desktop · $1.31/$2.00 5h 65% resets 12-25 15:30 · 12000/5000000 tokens day 0%`.
  Like `/v1/fusebox/status` it counts as no request, so a key that is out of budget can still
  read it. A shared key gets its recent requests only: its tokens and spend are not counted apart.

```sh
curl -s -H "authorization: Bearer $HIBOX_KEY" "<host>/v1/hibox/usage?format=line"
```

Not changed yet: client keys are still stored as plain text in `config.yaml` and shown in the
dashboard to whoever holds the management key.

The dashboard edits them too: a client's **Limits** form under Config, Clients has the list of
limits, the requests at once and the extra for now. What to write there is in
[the HiBox dashboard](hibox-dashboard.md#what-to-write-in-the-limits-form). The defaults
(`client-limits`) are still set in `config.yaml`.
