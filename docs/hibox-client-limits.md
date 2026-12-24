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
| OpenAI-style body | `rate_limit_error` | `usage_limit_reached`, with `resets_at` (Unix seconds) and `resets_in_seconds` |
| Claude-style body | `rate_limit_error` | `rate_limit_error`; the message says when it resets |

The message names the reset: `this key used its 5000000 tokens for today; it resets at midnight
(2026-12-25 00:00, Asia/Ho_Chi_Minh)`.

## Keys in the URL

A key in the URL (`/v1/models?key=...`) ends up in proxy logs and browser history. Gemini's older
clients send it that way, so it still works by default. `allow-query-key: false` refuses it with
`401`; a key in a header (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`) always works.
The MCP endpoint (`/mcp`) takes a key from a header only, whatever this setting says.

Not changed yet: client keys are still stored as plain text in `config.yaml` and shown in the
dashboard to whoever holds the management key.
