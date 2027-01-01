# Recording what a client asks (HiBox)

HiBox keeps numbers about every request: the model, the account, the time, the tokens. It does
not keep what was asked or answered. The content log is the one exception, and it is off until
you switch it on for a client.

Switch it on only for a key whose users know. A prompt can hold passwords, keys and private
code, and whoever holds the management key can read what is kept.

## Switching it on

Dashboard: on **Clients**, open a client, then **More limits**, **Record content**. The client's
line in the list then says **Content recorded**. The same switch turns it off. Neither needs a
restart.

Or in `config.yaml`:

```yaml
named-clients:
  - id: laptop
    label: Laptop
    key: fbx_...
    record-content: true   # left out when off
```

Only named clients can be recorded. A shared key (`api-keys`) never is.

## What is kept

One record for each request of a recorded client, written when the request ends:

| Field | What |
|---|---|
| `at`, `id` | when, and the request's number under Activity → Requests |
| `client`, `provider`, `model`, `status` | who asked, who answered, and how it ended |
| `latency_ms`, `input_tokens`, `output_tokens` | as in the request log |
| `question` | the last text the user wrote |
| `answer` | the text of the answer |
| `tools` | the names of the tools the answer called (at most 20) |
| `question_cut`, `answer_cut` | present when the text is only its beginning |

Not kept: the system prompt, earlier turns, tool arguments and tool results, files and images,
and the model's reasoning. An agent's turn that only hands back tool results records the last
thing the user themselves wrote. A request that fails is recorded with its status and whatever
was answered before it failed. Embedding, image and video requests are not recorded, and
neither is a request HiBox refuses before it reads it (a bad key, a body it cannot read).

When a request moves to another account, only the answer of the account that answered is kept.

## How long, and how much

```yaml
content-log:
  keep-days: 3      # today included (days in UTC)
  max-mb: 20        # all of it together
  max-chars: 4000   # of a question and of an answer; the rest is cut
```

These are the defaults. The records are in `content-log/` under the auth directory, one file a
day (`2027-01-01.jsonl`, one JSON record a line, readable only by HiBox's user on Linux and
macOS). Days older than `keep-days` are removed. When everything together passes `max-mb` the
oldest days go first; when today alone is at the limit, new records are not kept and the log
says `content not recorded`.

On a small machine keep `max-mb` well under the free disk. Nothing of the log is held in
memory.

## Reading it

Dashboard: **Activity → Requests**, **Recorded content**. Newest first, one client or all, **Show older**
for the page before. **Delete recorded content** removes what the page is showing (all of it,
or the chosen client's) after a yes.

With the management key:

| Call | Answers |
|---|---|
| `GET /api/content?client=&limit=&before=` | `records` newest first (`limit` 50, at most 500; `before` is a record's `at`), `recorded` (the clients recorded now), `keep` (the settings above) |
| `DELETE /api/content?client=` | removes every record, or one client's; answers `{"removed": n}` |

A client key cannot read the log, not even its own records.

## What the key's user sees

`hibox_my_usage` and `GET /v1/hibox/usage` say `"content_recorded": true` for a recorded key,
and nothing for the others. That is all HiBox tells them; telling the people is yours to do.

## Switching it off

Switching a client off stops new records. What was kept stays until you delete it or it ages
out.
