# pitchstone-gateway

A personal API gateway that sits in front of local services on this machine —
starting with [OpenClaw](https://github.com/openclaw/openclaw) — and is meant
to be the single thing exposed remotely via Tailscale.

## Architecture

```
                 Tailscale (Serve now, Funnel later)
                             |
                             v
                 this gateway  (127.0.0.1:8080)
                    |  API key auth, rate limiting
      +---------+---+-----------------+
      |         |                     |
 /openclaw/*   /<future-service>/*    /healthz (open)
      |
      v
 OpenClaw Gateway daemon (127.0.0.1:18789, loopback-only)
```

Key decisions and why:

- **OpenClaw's own Tailscale integration stays off** (`gateway.tailscale.mode:
  "off"` in `~/.openclaw/openclaw.json`, already the case on this machine).
  This gateway is the single front door instead of having two independently
  exposed services.
- **OpenClaw's gateway stays on loopback** (`gateway.bind: "loopback"`,
  already the case). Only this process talks to it, over `127.0.0.1:18789`.
- **This gateway also only binds to loopback** (`GATEWAY_BIND=127.0.0.1`).
  Tailscale Serve/Funnel terminates TLS and forwards to this port — the
  gateway itself never needs to listen on a public or LAN interface.
- **Auth is a shared API key** (`Authorization: Bearer <key>` or
  `X-API-Key: <key>`), checked with a constant-time comparison. This is the
  same pattern OpenClaw's own gateway uses internally, and it's the standard,
  low-friction choice for a personal gateway that will eventually be reachable
  from the public internet via Funnel — Funnel gives you TLS and routing, not
  application-level auth, so this fills that gap.
- OpenClaw's own gateway token is held **server-side only** (`.env`,
  gitignored) and injected onto proxied requests — external callers never see
  it or need their own OpenClaw credentials, they just need a gateway API key.
- **WebSocket upgrades are authenticated separately from HTTP requests.**
  OpenClaw's control plane (dashboard, device pairing, live sessions) runs
  over WebSocket, and upgrade requests are handled directly on the raw
  `http.Server` — they never pass through Express, so the `apiKeyAuth`
  middleware never sees them. `mountUpgrades()` in `src/proxy.ts` registers
  its own `server.on("upgrade", ...)` listener that re-checks the API key
  before proxying the upgrade; unauthenticated upgrade attempts get a `401`
  and the socket is closed before ever reaching OpenClaw. Verified locally:
  a WS connection to `/openclaw/` without a key is rejected, with a key it
  proxies through to OpenClaw's real gateway.

## Setup

```bash
npm install
cp .env.example .env
```

Edit `.env`:

- `GATEWAY_API_KEYS` — comma-separated list of keys you'll hand out to
  clients. Generate one with:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- `OPENCLAW_GATEWAY_TOKEN` — copy from `gateway.auth.token` in
  `~/.openclaw/openclaw.json`, or generate a fresh one with
  `openclaw doctor --generate-gateway-token`.

Run it:

```bash
npm run dev     # tsx watch, for local development
npm run build && npm start   # compiled, for a persistent run
```

Check it:

```bash
curl http://127.0.0.1:8080/healthz
curl -H "Authorization: Bearer <your key>" http://127.0.0.1:8080/openclaw/
```

## Talking to the OpenClaw agent through the gateway

OpenClaw exposes an OpenAI-compatible `/v1/chat/completions` endpoint on its
own gateway, but it's off by default — enable it once with:

```bash
openclaw config set gateway.http.endpoints.chatCompletions.enabled true --strict-json
openclaw gateway restart
```

Then, through this gateway (clients only ever need the gateway API key, never
OpenClaw's own token):

```bash
curl http://127.0.0.1:8080/openclaw/v1/chat/completions \
  -H "Authorization: Bearer <your gateway key>" \
  -H "Content-Type: application/json" \
  -d '{"model": "openclaw/default", "messages": [{"role":"user","content":"hi"}]}'
```

`model` is an **agent target**, not a provider/model id — use `"openclaw"`
or `"openclaw/default"` for the default agent, or `"openclaw/<agentId>"` for
a specific one (see `openclaw agents list`).

## POST /agent — text + file uploads to the OpenClaw agent

Unlike `/openclaw/*` (a blind reverse proxy), `/agent` is logic this gateway
owns directly: it accepts `multipart/form-data` with an optional `text` field
and zero or more `files`, and hands them to OpenClaw's default agent.

```bash
curl http://127.0.0.1:8080/agent \
  -H "Authorization: Bearer <your gateway key>" \
  -F "text=Summarize the attached file" \
  -F "files=@/path/to/document.txt"
```

Response: `{"reply": "...", "filesReceived": ["document.txt"]}`.

### Images — real vision analysis

Images (jpeg/png/gif/webp/heic/heif) are sent as genuine OpenAI-style
`image_url` content parts (base64 `data:` URIs) on the same
`/v1/chat/completions` call — confirmed working end-to-end by reading
OpenClaw's own source (`dist/server-*.js`, `handleOpenAiHttpRequest`) and
testing directly against it. Two things were required to make this actually
work, beyond just sending the right payload shape:

1. **The model's capability metadata in `openclaw.json` has to declare image
   input.** OpenClaw decides whether a model can see images from its own
   static config (`models.providers.<provider>.models[].input`), not from a
   live capability query — even though Ollama itself reported `gemma4:latest`
   as vision-capable, OpenClaw silently dropped images until this was fixed:
   ```bash
   openclaw config set 'models.providers.ollama.models[1].input' '["text","image"]' --strict-json
   openclaw gateway restart
   ```
   (Check the array index for your own model with
   `node -e "console.log(require('/Users/kartikvijayvergiya/.openclaw/openclaw.json').models.providers.ollama.models)"`.)
2. **The prompt needs an explicit nudge.** Even with vision enabled, the
   model sometimes tries to call an image-analysis tool instead of using the
   image already in its context — `src/agent.ts` appends a line telling it
   not to whenever images are attached.

Limits: 10 files per request, 25MB per file overall; for images specifically,
max 8 images/request, 10MB/image, 20MB total image bytes (mirrors OpenClaw's
own `/v1/chat/completions` limits so you get a clear 400 from *this* gateway
instead of an opaque rejection from OpenClaw).

### Non-image files

OpenClaw's chat completions message parser only understands `text` and
`image_url` content parts — no generic "file" part. So non-image files (code,
text, PDFs, etc.) are staged under `<OpenClaw workspace>/uploads/<request-id>/`
instead — a location OpenClaw's agent can already read via its own
filesystem tools (`tools.profile: "full"`) — and the prompt just tells the
agent where to look. Files are deleted after the request completes either
way.

## POST /transactions, GET /transactions[/:id], DELETE /transactions/:id — storing extracted records

Separate from `/agent` — this doesn't call OpenClaw at all, it just stores
whatever JSON body you send it in a local Postgres database
(`pitchstone_gateway`, table `transactions`). Typical flow: call `/agent` to
extract a structured record (e.g. from a receipt screenshot), then `POST` its
`reply` JSON here yourself.

```bash
# setup, once:
brew install postgresql@16 && brew services start postgresql@16
createdb pitchstone_gateway
psql -d pitchstone_gateway -f schema.sql   # see src/db.ts for the table definition

# store a record:
curl -X POST http://127.0.0.1:8080/transactions \
  -H "Authorization: Bearer <your gateway key>" \
  -H "Content-Type: application/json" \
  -d '{"amount": "₹140", "currency": "INR", "date_time": "30 Jun 2026, 2:50 pm", ...}'

# list recent records (default 50, max 200 via ?limit=):
curl http://127.0.0.1:8080/transactions -H "Authorization: Bearer <your gateway key>"

# fetch one:
curl http://127.0.0.1:8080/transactions/1 -H "Authorization: Bearer <your gateway key>"

# delete one (returns the deleted row under "deleted", 404 if it didn't exist):
curl -X DELETE http://127.0.0.1:8080/transactions/1 -H "Authorization: Bearer <your gateway key>"
```

**Schema** (`transactions` table): fixed columns — `amount` (numeric),
`currency`, `transaction_date` (timestamptz), `sender`, `recipient`,
`reference_id`, `status` — plus `raw_json` (jsonb, the entire posted body,
always kept in full) and `created_at`.

**Field mapping is best-effort** (`src/transactions.ts`, `mapToColumns`):
the agent's JSON output shape varies by what it actually extracted, so this
tries common key aliases (`amount`/`total`/`value`,
`date_time`/`date`/`datetime`/`timestamp`, `transaction_id`/`reference_id`/
`google_transaction_id`, etc.), strips currency symbols and infers currency
from them (₹→INR, $→USD, €→EUR, £→GBP) when not explicit, and stringifies
nested objects (e.g. a `sender` that's `{bank, masked_account}` rather than
a plain string). Anything the mapping misses is still fully preserved in
`raw_json` — columns can be altered or backfilled from it later without
losing data.

Configured via `DATABASE_URL` in `.env` (default:
`postgresql://127.0.0.1:5432/pitchstone_gateway`, trust auth over TCP to
localhost — set up automatically by the Homebrew Postgres install, no
password needed for local connections).

### Timeouts

More files generally means more tool calls (the agent reading each one) and a
longer overall turn, so two separate timeouts both need headroom — and they
must stay ordered correctly, or one cuts the request off before the other
gets a chance to fail gracefully:

1. **OpenClaw's own agent-turn timeout** (`agents.defaults.timeoutSeconds`,
   currently `840`s / 14 min) and **LLM idle timeout**
   (`agents.defaults.llm.idleTimeoutSeconds`, currently `300`s / 5 min — no
   token received within this long aborts). Change with:
   ```bash
   openclaw config set agents.defaults.timeoutSeconds 840 --strict-json
   openclaw config set agents.defaults.llm.idleTimeoutSeconds 300 --strict-json
   openclaw gateway restart
   ```
2. **This gateway's own wait on its call to OpenClaw**
   (`AGENT_REQUEST_TIMEOUT_MS` in `.env`, currently `900000`ms / 15 min —
   only applies to `/agent`; the `/openclaw/*` reverse proxy itself still
   imposes no timeout of its own).

`AGENT_REQUEST_TIMEOUT_MS` is intentionally set **higher** than OpenClaw's
own `timeoutSeconds` — that way OpenClaw always times out first and returns
a proper JSON error ("Request timed out... increase
`agents.defaults.timeoutSeconds`"), instead of this gateway aborting the
connection first. Keep that ordering if you raise either value further.

## Adding another service

Edit `src/routes.ts` and add an entry:

```ts
{
  prefix: "/myservice",
  target: "http://127.0.0.1:3000",
  // optional: inject an upstream-specific secret the same way openclaw's is
  injectHeaders: () => ({ "X-Internal-Token": process.env.MYSERVICE_TOKEN ?? "" }),
},
```

Requests to `/myservice/*` on the gateway are forwarded to
`http://127.0.0.1:3000/*` (the prefix is stripped) and still require a valid
gateway API key.

## Running persistently (macOS)

Set up as a LaunchAgent (same mechanism OpenClaw's own daemon uses):
`~/Library/LaunchAgents/com.pitchstone.gateway.plist`, running the built
`dist/index.js` with `RunAtLoad` + `KeepAlive` — it starts on login and
auto-restarts if it crashes. Verified: killed the process with `kill -9` and
it came back within ~3s.

Logs: `logs/gateway.log` / `logs/gateway.err.log` in the project directory
(gitignored).

Common commands:

```bash
# after changing source, rebuild and restart:
npm run build
launchctl kickstart -k gui/501/com.pitchstone.gateway

# check status:
launchctl print gui/501/com.pitchstone.gateway

# stop it entirely:
launchctl bootout gui/501/com.pitchstone.gateway

# start it again:
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.pitchstone.gateway.plist
```

## Exposing it via Tailscale

Tailscale isn't installed on this machine yet. Rough path from here, in
stages — start with Serve (tailnet-only) and only move to Funnel (public)
once you're comfortable with the exposure:

1. **Install**: `brew install tailscale`, then `sudo tailscale up` to join
   your tailnet (or install the Mac App Store app if you'd rather manage it
   via GUI).
2. **Tailnet-only access (Serve)** — reachable from your other tailnet
   devices, not the public internet:
   ```bash
   tailscale serve --bg 8080
   ```
   This gives you an HTTPS URL like `https://<device>.<tailnet>.ts.net`
   that forwards to this gateway on `127.0.0.1:8080`. Gateway API key auth
   still applies on top.
3. **Public access (Funnel)** — once you're ready for non-tailnet devices to
   reach it:
   ```bash
   tailscale funnel --bg 8080
   ```
   Funnel requires Tailscale v1.38.3+, MagicDNS, HTTPS enabled on the tailnet,
   and only proxies ports 443/8443/10000 externally (it maps that down to
   your local port automatically — you don't change `GATEWAY_PORT`).
   Because this is now public internet, make sure before flipping this on:
   - `GATEWAY_API_KEYS` has strong, unique keys (not the dev default).
   - Rate limiting (already on, 120 req/min/IP in `src/index.ts`) is tuned
     to what you expect.
   - You're comfortable that anything under `/openclaw/*` and any future
     route is something you'd be okay with a leaked key exposing — rotate
     keys in `.env` any time you suspect compromise.

## Security notes

- `.env` is gitignored — never commit real keys/tokens.
- The gateway process itself should keep running as your own user, not root.
- `/healthz` is intentionally unauthenticated (for Tailscale/monitoring
  probes) but reveals nothing about upstream services.
- If you add a service that has its own sensitive HTTP API, prefer the same
  pattern as OpenClaw: keep that service on loopback, only this gateway talks
  to it, and it never needs its own public/tailnet exposure.
