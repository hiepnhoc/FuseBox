---
name: hibox
description: Use when this agent's model requests go through a HiBox proxy and a request fails with 429, 503 or an unknown-model error, before long or parallel work, when picking a model id, or when asked how much quota or budget is left. Says which hibox_* tool to call and what to do with the answer.
---

# Working through HiBox

HiBox is the proxy between this agent and its model providers. It holds several accounts,
spreads requests over them, and can give each client key its own limits. Its tools only read;
none of them changes anything or costs quota.

## Which tool

| When | Call | Look at |
|---|---|---|
| A request failed with 429 or 503, or work is about to take long | `hibox_status` | `status` (`ready` or `unavailable`), `accounts.ready`, and per provider the pooled quota used and the next reset |
| Choosing a model, or a request said the model is unknown | `hibox_models` (pass `model` for one id) | `available`; when false, `why` and `back_at` |
| "How much do I have left?", or a 429 that says `this key used …` | `hibox_my_usage` | `windows`: each limit with `used`, `limit`, `percent`, `reached`, `resets_at`; `last_errors` for why recent requests failed |
| Is it slow, and is that HiBox or the provider? | `hibox_my_usage` | `recent.speed`: `first_word_ms`, `whole_ms` and `proxy_ms` (HiBox's own part before the provider had the request), each as `p50` and `p95`, and the same for each of `models` |
| Is the prompt cache hit? | `hibox_my_usage` | `recent.cache`: `percent` of the input read from the cache, and the same for each of `models`; no `cache` means no provider said |
| The owner asks what needs attention (only offered to listed keys) | `hibox_problems`, then `hibox_accounts` | each problem's `title`, `detail` and `link` |

If the tools are not there, the same reads work over HTTP with the client key in a header:
`GET /v1/hibox/usage`, `GET /v1/fusebox/status` and `GET /v1/models`. Add `?format=line` to the
first two for one line of text.

## Reading a refusal

- **429 with `Retry-After`**: too fast, or too many requests at once. Wait that long and try again.
- **429 with `x-should-retry: false`**, error `usage_limit_reached` or a message that starts
  `this key used`: this key's own limit is spent. Trying again gets the same answer until the
  reset time in the message. Do not loop. Say what is spent and when it resets, then either
  wait for the reset or go on with work that needs no model.
- **429 or 503 that names accounts or a provider's quota**: the pool behind the model is dry or
  paused. Call `hibox_status`. If another model is `available` in `hibox_models` and fits the
  task, say so before switching; do not switch silently.
- **503 `usage totals are refreshing`**: HiBox just started and is reading the key's use. Try
  again in the seconds `Retry-After` gives.
- **403**: the key may not use that model, tool or address. `hibox_models` lists what it may use.
- **Unknown model**: use an id exactly as `hibox_models` or `/v1/models` lists it. Do not guess
  a provider's own name for it.

## Before long or parallel work

1. Call `hibox_status`. If `status` is `unavailable`, or the pool the task needs is near its
   limit with the reset far off, say so before starting.
2. Call `hibox_my_usage`. A limit over 80% (`warn`) with hours to its reset is worth telling,
   and worth planning smaller steps around.
3. If the key has `max_parallel`, run no more requests at once than that. More get a 429 with
   `Retry-After: 1`.

## Rules

- Never ask for, print or store HiBox's management key. These tools take a client key only.
- Never put a key in a URL, a link or a committed file. It belongs in an environment variable
  or the tool's own secret store.
- The tools name no account unless the key is listed for account details. Do not try to work
  around that.
