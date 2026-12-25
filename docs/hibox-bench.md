# How fast HiBox answers

`scripts/hibox-bench.cjs` asks a running HiBox for real answers and times them, model by model.
It needs Node 18 or newer and nothing else.

```sh
HIBOX_KEY=<a client key> node scripts/hibox-bench.cjs \
  --url https://<host> --models gpt-6-astra,claude-sonnet-5-6
```

On Windows, with the key already in the `HIBOX_KEY` variable:

```powershell
node scripts/hibox-bench.cjs --url https://<host> --models gpt-6-astra,claude-sonnet-5-6
```

The key is read from `HIBOX_KEY` (or `FUSEBOX_KEY`) and from nowhere else. It is not taken on
the command line, where other programs on the machine can read it, and it is in no output.

## It sends real requests

Every request reaches a real account and uses its quota. So the test is small unless you say
otherwise:

- 50 requests for each model, one at a time. `--requests` and `--parallel` change that; more
  than 200 for a model needs `--many`.
- Each asks for the numbers 1 to 60: about 20 tokens in, about 120 out.
- A model that fails five times in a row is left (`--stop-after`), so a broken account is not
  asked fifty times.

Try one request of each model first (`--requests 1 --baseline 0`) to see which ones answer.

## What the numbers mean

| Column | What it is |
| --- | --- |
| Answered | Requests that gave an answer, of those asked. |
| First word | From sending the request to the first piece of the answer (or of the model's thinking). This is the wait a person feels. |
| Whole answer | From sending the request to the end of the answer. |
| Letters a second | How fast the answer was written once it had begun. Use this to compare models. |
| Tokens a second | The same in tokens, as the provider counts them. Providers count differently: some count their thinking, some only estimate. Do not compare across providers. |
| Answers a minute | Answers in the time the run took. With `--parallel 1` this is 60 over the average whole answer. |

"Half" is the time half of the requests stayed under (the median). "95%" is the time 95 in 100
stayed under: the slow ones a person will meet a few times a day.

### HiBox alone

Three kinds of request never reach a model, and show what HiBox and the network cost by
themselves:

- **Health check** (`/healthz`): the network and nothing else.
- **Model list** (`/v1/models`): the key is checked and the list built.
- **Refused request**: a chat request for a model that does not exist. HiBox reads the key, the
  body and its routes, and refuses. This is the nearest to what HiBox adds to a real request.

The first request of each kind opens the connection (a TLS handshake) and is slower; it is shown
apart. The rest reuse the connection, as a coding tool does.

What is left of "first word" after the refused request's time is the provider's own wait.

## Files

- `--md FILE` writes the tables, `--json FILE` every single measurement.
- Results kept in this repository: [2026-12-26, HiBox on Fly](hibox-bench-2026-12-26.md).

## Tests

`tests/hibox-bench.test.cjs` runs the tool against a stand-in HiBox on the same machine. No
test reaches a real proxy or a model.
