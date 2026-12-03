# muse.ai protocol notes

How the muse.ai web app (Meta's "Muse" personal agent, not Muse Code at
api.meta.ai) talks to its agent VM. Mapped on 2026-12-03 from the web app's
JavaScript and checked with a working Python client (chat, image, video, media
download, threads).

## 1. Account session (HTTPS, muse.ai cookies)

- `GET https://muse.ai/api/session` → `vm_id`, `vm_name`, `endpoint_url`
  (`wss://<vm_id>.metaaivm.com/`), `vm_type` (`hatch_vm` = standard VM),
  `cvm_eligibility`, `vms[].notary_token_expiration_ts`.
- `POST https://muse.ai/api/hatch/token` `{vmAddress: endpoint_url, vmName}` →
  `{token: "muse-secret-…", notary_token: "endorsement.v1…"}`. The token has
  only `iat`; the same token comes back for a while. The notary token lasts
  about 20 hours.
- A plain HTTP client gets 401 on `/api/session` without cookies and 403 on
  `POST /api/hatch/token` and on `POST /api/auth/native/restart` (the first
  step of the email OTP sign-in). Sign-in therefore happens in a real browser.

## 2. Tunnel (WebSocket + Noise)

URL: `wss://hatch.metaaivm.com/v1/noise?vm_id=…&auth_token=<token>&notary_token=<notary>&app_id=hatch-web&app_version=2&request_id=<uuid>`

Handshake: plain `Noise_XX_25519_AESGCM_SHA256`, empty prologue, client is the
initiator, one WebSocket binary message per handshake message.

- Message 1 payload: protobuf `{1: bytes(32 random nonce)}`.
- Message 2 (≥ 96 bytes): server ephemeral, encrypted server static, payload.
  The payload is attestation for a standard VM; a confidential VM sends an RV
  challenge (`{1 attestation, 2 state 1|2, 3 vm_nonce(32), 4 vm_proof}`) and
  then needs a recovery key that lives in the browser's IndexedDB. Standard VMs
  only are supported.
- Message 3: fresh static key, empty payload for a standard VM.
- Split: first cipher sends, second receives. AES-GCM nonce = 4 zero bytes +
  big-endian u64 counter, empty associated data.

Every later WebSocket message is one encrypted `ingress_rev_proxy.NoiseTransportFrame`:

```
NoiseTransportFrame { int64 chunk_id = 1; uint32 chunk_index = 2; uint32 total_chunks = 3; bytes payload = 4; }
```

Payloads are cut at 65489 bytes (≤ 256 chunks) and joined by `chunk_id`. The
joined payload is `hatch.noise.ServiceRequest { ServiceType service = 1; bytes payload = 2; }`
going out (service 0 = daemon) and `ServiceResponse { bytes payload = 1; }`
coming back; the inner payload is a `ServiceFrame`:

```
ServiceFrame { int64 stream_id = 1; oneof kind { ApplicationRequest request = 2;
  ApplicationResponse response = 3; BodyChunk body_chunk = 4; Reset reset = 5; } }
ApplicationRequest  { string verb = 1; string path = 2; repeated Header headers = 3; bytes body = 4; bool end_body = 5; }
ApplicationResponse { int32 status = 1; repeated Header headers = 2; bytes body = 3; bool end_body = 4; }
BodyChunk { bytes data = 1; bool end_body = 2; }
Reset { Code code = 1; string reason = 2; }   // 1 CANCELLED … 6 SERVICE_UNAVAILABLE
Header { string key = 1; string value = 2; }
```

Stream ids start at 1 per connection. Headers sent: `Content-Type:
application/json`, `x-request-id`, `x-app-id: hatch-web`, `Accept-Encoding:
zstd`. With zstd the body chunks are one zstd stream per request stream.

## 3. Calls

- `POST /chat/subscribe {}` → NDJSON events for the main chat;
  `{session_id}` → events for one thread. Each line: `{event, payload, seq, ts_ms, type:"event"}`.
- `POST /chat/stream {message, timezone, session_id?}` → `{channel, is_thread,
  message_id, session_id}`. A new random `session_id` creates a thread, so each
  job gets its own context.
- `POST /session/delete {"method":"/api/session/delete","session_id"}` removes a thread.
- `GET /api/session/list?include_peer_sidechats=true` lists chats and threads.
- `GET /media/raw/<path>` returns a generated file (`content-type`, `content-length`).

Reply events on the thread subscription: `agent.status` (`working`,
`making_something`, `responding`, `online`), `delta.message_start`,
`delta.text_append {text}`, `delta.presentation {kind: image|video, data:
{images|videos: [{path: sandbox://workspace/…, mime, width, height, byte_len,
variants.original}]}}`, `delta.message_done {resources, transcript}`,
`task.status {status: running|completed}`. A turn can hold several messages
(e.g. the video, then a note about its length); it is over when `task.status`
says `completed` after a `delta.message_done`.

Observed timings: text ~5 s, image ~13 s (1600×1600 webp), video ~40 s
(10 s, 960×960 mp4; 10 s is the shortest clip).
