# HiBox on Fly: how fast it answers (2026-12-26)

A small test of HiBox `0.21.1-hibox.5` on Fly (Singapore, one shared CPU, 256 MB), asked from
a PC in Vietnam on 2026-12-25 at 17:07 UTC. Made with [`scripts/hibox-bench.cjs`](hibox-bench.md); every measurement is in
[hibox-bench-2026-12-26.json](hibox-bench-2026-12-26.json).

**In short:** HiBox itself adds almost nothing. A request it answers without a model takes
47 ms, and that is the trip to Singapore and back. The wait a person feels is the provider's:
0.8 to 2.2 seconds to the first word, depending on the model. All 250 requests were answered.

## What was asked

- Five models, 50 requests each, one at a time: 250 requests.
- Each asked for the numbers 1 to 60. About 170 letters come back.
- Before them, 30 requests of each of three kinds that reach no model.

## The models

| Model | Answered | First word (half / 95%) | Whole answer (half / 95%) | Letters a second | Answers a minute |
| --- | --- | --- | --- | --- | --- |
| claude-haiku-5-5 | 50 of 50 | 0.78 s / 0.88 s | 1.06 s / 1.15 s | 603 | 56.1 |
| claude-sonnet-5-6 | 50 of 50 | 1.00 s / 1.62 s | 1.57 s / 1.73 s | 297 | 37.8 |
| gpt-6-luna | 50 of 50 | 0.88 s / 1.10 s | 3.04 s / 3.26 s | 78 | 19.5 |
| gpt-6-astra | 50 of 50 | 1.76 s / 2.83 s | 3.95 s / 4.68 s | 78 | 14.9 |
| gpt-6.3-astra | 50 of 50 | 2.23 s / 3.23 s | 4.42 s / 5.25 s | 78 | 13.3 |

"Half" is the time half of the requests stayed under; "95%" the time 95 in 100 stayed under.

The slowest single request of each model, to the whole answer: 1.32 s (haiku), 2.19 s (sonnet),
4.18 s (gpt-6-luna), 5.01 s (gpt-6-astra), 6.06 s (gpt-6.3-astra). Nothing hung and nothing
failed.

## HiBox alone

| Request | Answers | Half | 95% | Slowest | The first one |
| --- | --- | --- | --- | --- | --- |
| Health check (`/healthz`) | 30 × 200 | 47 ms | 53 ms | 308 ms | 308 ms |
| Model list (`/v1/models`, 188 models) | 30 × 200 | 51 ms | 52 ms | 52 ms | 50 ms |
| Refused request (a model that does not exist) | 30 × 404 | 47 ms | 49 ms | 49 ms | 49 ms |

- The very first request took 308 ms: it opened the connection. The rest reuse it.
- A refused chat request is read whole by HiBox (key, body, routes) and takes the same 47 ms as
  the health check, which does nothing. So HiBox's own work is too small to see next to the
  network: a millisecond or two at most.
- Building the list of 188 models costs about 4 ms more.

## Reading it

- **HiBox is not what you wait for.** Of the 780 ms to the first word of the fastest model,
  about 47 ms is the network and HiBox; the rest is the provider. For the GPT models it is 2 to
  5 percent of the wait.
- **The Claude models (through Kiro) are the quick ones here**: the first word in about a
  second or less, the whole short answer in 1 to 1.6 seconds.
- **The GPT models (through Codex) all write at the same 78 letters a second.** Three requests
  on the provider's own API shape (`/v1/responses`, where nothing is translated) gave the same
  78, and the Claude models come through the same HiBox eight times faster. So
  this pace is the provider's, not HiBox's and not the translation's.
- **gpt-6-luna starts as fast as haiku** (0.88 s) and then writes at the GPT pace. The astra
  models think first: 1.8 and 2.2 seconds before the first word.
- **Little spread.** The 95% times are close to the half times, so a slow answer is rare. The
  widest are the astra models' first word (1.76 s against 2.83 s).
- The machine stayed up: health check passing, no out-of-memory line in the log, after the run.

Token counts are left out of the table because the providers count differently: Codex counted
123 tokens for the 170 letters (its thinking is in there), Kiro estimated 43. Kiro also counted
about 2,160 tokens in for a 23-token question: it adds its own instructions.

## What did not answer

One request of each was tried before the run, and these two were left out:

- `accounts/fireworks/models/deepseek-v4p1-flash` (the OpenAI-compatible accounts): HiBox
  refused in 49 ms with 429, "all accounts … are rate limited; next available in 283972s"
  (about 79 hours).
- `muse-chat`: 401, "muse.ai refused the tunnel: 403". That account needs signing in again.

## What this test does not say

- **One request at a time.** It says nothing about ten people asking at once. That is the next
  test worth making, with `--parallel`.
- **Short questions.** A coding tool sends tens of thousands of tokens with each request. The
  first word then takes longer, and the provider's cache matters. Not measured here.
- **One place, one evening.** Asked from Vietnam; from elsewhere the 47 ms is another number.
  Providers are slower at their busy hours.
- **Fifty is few.** Enough to see the usual time; the 95% figure rests on the three slowest
  requests of each model.

## Again

```sh
HIBOX_KEY=<a client key> node scripts/hibox-bench.cjs --url https://hibox-hiepnhoc.fly.dev \
  --models gpt-6-astra,gpt-6.3-astra,gpt-6-luna,claude-sonnet-5-6,claude-haiku-5-5 \
  --requests 50 --baseline 30 --md out.md --json out.json
```
