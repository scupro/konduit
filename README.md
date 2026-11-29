# Konduit

**Konduit (萬模關): a small personal AI API gateway. One endpoint for all your LLMs.**

English | [正體中文](README.zh-TW.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/deregut/konduit)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/deregut/konduit&env=ADMIN_TOKEN,UPSTASH_REDIS_REST_URL,UPSTASH_REDIS_REST_TOKEN&envDescription=Admin%20password%20and%20Upstash%20Redis%20REST%20credentials&project-name=konduit)
[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/deregut/konduit)

Konduit sits between your agents and apps and every LLM provider you use. You point every OpenAI- or Anthropic-compatible client at one URL with one key. Konduit picks a healthy upstream, rotates your API keys, fails over when a provider is down, and records what each client used.

- **One endpoint, two dialects.** OpenAI-compatible `/v1/chat/completions`, `/v1/models` and `/v1/embeddings`, plus an Anthropic-compatible `/v1/messages`. Streaming, tools / function calling and vision all work.
- **Native providers.** OpenAI, Anthropic, Google Gemini, OpenRouter, and any OpenAI-compatible relay (custom base URL).
- **Built-in translation.** Requests convert both ways between OpenAI and Anthropic: messages, system prompts, tools and tool calls, images, SSE stream events, usage and stop reasons. OpenAI ↔ Gemini conversion is built in too.
- **High availability.** Providers and models have priorities. Each provider has a key pool with round-robin rotation. A key that returns 429 or 5xx cools down with exponential backoff and honours `Retry-After`. Failover chains across providers, with loop prevention (a visited set plus a hop limit). Each provider:model target has a circuit breaker (closed, open, half-open). Smart routing weighs priority, health, latency and weights.
- **Model aliases.** One alias maps to an ordered list of `provider:model` targets, for example `smart → anthropic:claude-sonnet-4-5, openrouter:anthropic/claude-sonnet-4.5, openai:gpt-5`.
- **Client keys.** Issue a key per agent or app. Each key can be limited to certain models (wildcards allowed) and given optional rpm, daily request and monthly token limits. Keys can expire, and you can disable them.
- **Usage monitoring.** Requests, tokens, errors and latency per key, provider and model, stored in hourly buckets and charted in the dashboard.
- **Admin dashboard.** Served by the gateway itself, in English or 正體中文, and usable on a phone. From it you manage the key pool, providers, models (including fetching the model list from upstream), aliases and client keys. It also has usage charts, a live streaming playground, health and circuit state, Telegram and Slack alerts, and one-click backup export and import.
- **Three deploy targets, one TypeScript core** (built on [Hono](https://hono.dev)): Cloudflare Workers + D1 (free, recommended), Vercel or Netlify + Upstash Redis (free), or Docker / Node with SQLite (and optional Redis).
- **No AI SDKs.** Upstream calls are plain `fetch`. It does not use the Vercel AI SDK or the Vercel AI Gateway.

---

## Contents

1. [Deploy](#deploy)
   - [Cloudflare Workers + D1 (recommended)](#1-cloudflare-workers--d1-recommended)
   - [Vercel + Upstash Redis](#2-vercel--upstash-redis)
   - [Netlify + Upstash Redis](#3-netlify--upstash-redis)
   - [Docker / self-host](#4-docker--self-host-vps-nas)
2. [First-time setup](#first-time-setup)
3. [Environment variables](#environment-variables)
4. [Connecting agents and apps](#connecting-agents-and-apps)
5. [How routing works](#how-routing-works)
6. [Storage and usage accounting](#storage-and-usage-accounting)
7. [Backup and migration](#backup-and-migration)
8. [Security](#security)
9. [Architecture](#architecture)
10. [Development](#development)
11. [Limits and caveats](#limits-and-caveats)

---

## Deploy

Every target needs **`ADMIN_TOKEN`**, the password for the dashboard at `/admin`. Generate a long random one, for example with `openssl rand -hex 24`.

### 1. Cloudflare Workers + D1 (recommended)

The free plan is enough for personal use. D1 is the primary store. It holds configuration, upstream keys, aliases, client keys and hourly usage. Circuit-breaker and cooldown state lives in isolate memory, so the gateway never writes to storage once per request just to track health. You can also turn on light persistence, at most one write per minute.

**One-click:** press **Deploy to Cloudflare** above. Cloudflare clones the repo into your GitHub account, creates the D1 database, runs the migrations (the `deploy` script) and deploys. Then set the secret:

```bash
npx wrangler secret put ADMIN_TOKEN
```

**Manual:**

```bash
git clone https://github.com/deregut/konduit && cd konduit
npm install
npx wrangler login

# 1) Create the D1 database and copy the printed database_id into wrangler.toml
npx wrangler d1 create konduit-db

# 2) Apply the schema (migrations/0001_init.sql)
npx wrangler d1 migrations apply DB --remote

# 3) Set the admin password
npx wrangler secret put ADMIN_TOKEN

# 4) Deploy
npx wrangler deploy
```

Open `https://konduit.<your-subdomain>.workers.dev/admin`.

**Local development:**

```bash
cp .dev.vars.example .dev.vars          # set ADMIN_TOKEN
npx wrangler d1 migrations apply DB --local
npx wrangler dev                        # http://localhost:8787/admin
```

Notes:
- The Worker also runs `CREATE TABLE IF NOT EXISTS` when an isolate starts, so a missed migration still works. Set `D1_AUTO_MIGRATE=false` if you prefer to rely on migrations only.
- For a schema change, add `migrations/0002_*.sql` and run `npx wrangler d1 migrations apply DB --remote`.
- If you put a custom domain in front, nothing else changes. The dashboard and API share one origin.

### 2. Vercel + Upstash Redis

Konduit runs as a single **Edge Function** (`api/index.ts`). Edge functions stream responses, so long completions are not cut off by the Node function timeout. Edge functions must start their response within 25 seconds and can then stream for up to 300 seconds.

1. Create a free Redis database at [Upstash](https://console.upstash.com). You can also add it from the Vercel Marketplace (Storage → Upstash), which injects `KV_REST_API_URL` and `KV_REST_API_TOKEN`. Konduit accepts either naming.
2. Press **Deploy with Vercel** above, or import the repo in the Vercel dashboard.
3. Set the environment variables:
   - `ADMIN_TOKEN`
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or the `KV_REST_API_*` pair)
4. Deploy, then open `https://<project>.vercel.app/admin`.

`vercel.json` rewrites every path to `/api`, so `/v1/*`, `/admin` and everything else go to the gateway.

### 3. Netlify + Upstash Redis

Konduit runs as a Netlify **Edge Function** (Deno, with streaming support). The build step bundles it into `netlify/edge-functions/konduit.js`.

1. Create an Upstash Redis database (as above).
2. Press **Deploy to Netlify** above, or import the repo. `netlify.toml` already sets the build command to `npm run build:netlify` and the publish directory to `public`.
3. Under Site configuration → Environment variables, add `ADMIN_TOKEN`, `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
4. Trigger a deploy, then open `https://<site>.netlify.app/admin`.

### 4. Docker / self-host (VPS, NAS)

A long-running Node process has no serverless time limits, which suits long streams and agent loops. Storage defaults to **SQLite** through Node's built-in `node:sqlite`, so there is no native addon to compile. It is saved in the `/data` volume.

```bash
git clone https://github.com/deregut/konduit && cd konduit
echo "ADMIN_TOKEN=$(openssl rand -hex 24)" > .env
docker compose up -d --build
# → http://<host>:8787/admin
```

Other storage options (set `STORAGE`):

| `STORAGE` | What it uses |
|---|---|
| `sqlite` (default) | `DATA_DIR/konduit.db` (`/data` in Docker) |
| `file` | A single JSON file, `DATA_DIR/konduit.json` |
| `redis` | `REDIS_URL`, through `ioredis` (included in the image). Uncomment the `redis` service in `docker-compose.yml`. |
| `upstash` | `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` |
| `memory` | Nothing persisted (testing only) |

**Without Docker** (Node ≥ 22.13):

```bash
npm install
npm run build:node
ADMIN_TOKEN=... node dist/node/server.mjs      # PORT defaults to 8787
```

Put it behind a reverse proxy such as Caddy, nginx or Traefik for TLS. Turn off response buffering on `/v1/*`; Konduit already sends `X-Accel-Buffering: no`.

---

## First-time setup

1. Open `/admin` and sign in with `ADMIN_TOKEN`.
2. **Providers → + Add provider.** Choose a type, paste one or more API keys (one per line) and save. The base URL is optional for OpenAI, Anthropic, Gemini and OpenRouter. It is required for `openai-compatible` relays, for example `https://my-relay.example.com/v1`.
3. Choose **Edit → Fetch from upstream** to load the provider's model list, tick the models you want and save. Turn on *Accept model names not listed* for relays that serve anything.
4. *(Optional)* **Aliases.** Create, for example, `smart` with targets in failover order:
   ```
   anthropic:claude-sonnet-4-5
   openrouter:anthropic/claude-sonnet-4.5
   openai:gpt-5
   ```
5. **Client keys → + New client key.** Copy the key, which is shown only once.
6. **Playground.** Send a test message, with or without streaming. The status line shows which provider and model answered and how many attempts it took.

---

## Environment variables

| Variable | Targets | Description |
|---|---|---|
| `ADMIN_TOKEN` | all | **Required.** Admin password. The dashboard and admin API are disabled without it. |
| `CORS_ORIGINS` | all | Comma-separated origins allowed to call `/v1/*` from a browser. Overrides the dashboard setting. The default is `*`. |
| `CONFIG_CACHE_TTL_MS` | all | How long an instance caches the configuration. Default 10000 (5000 on Node). |
| `USAGE_FLUSH_MS` | all | Minimum gap between usage writes. Default 0 on serverless (an upsert after each request, through `waitUntil`) and 5000 on Node. |
| `D1_AUTO_MIGRATE` | Cloudflare | Set to `false` to skip `CREATE TABLE IF NOT EXISTS` at isolate start. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Vercel, Netlify, Node | Upstash REST credentials. `KV_REST_API_URL` / `KV_REST_API_TOKEN` also work. |
| `REDIS_PREFIX` | Redis/Upstash | Key prefix (default `konduit`). |
| `STORAGE` | Node | `sqlite` / `file` / `redis` / `upstash` / `memory`. |
| `DATA_DIR`, `SQLITE_PATH`, `FILE_PATH` | Node | Data locations (default `./data`, `/data` in Docker). |
| `REDIS_URL` | Node | For `STORAGE=redis`. |
| `PORT`, `HOST` | Node | Listen address (default `0.0.0.0:8787`). |

Routing settings (max attempts, cooldowns, circuit thresholds, timeouts, retention) and alert channels are set in the dashboard under **Settings** and stored with the rest of the configuration.

---

## Connecting agents and apps

Konduit speaks both dialects on the same base URL:

| Client type | Base URL | Key |
|---|---|---|
| OpenAI-compatible | `https://<gateway>/v1` | `Authorization: Bearer sk-kd-…` |
| Anthropic-compatible | `https://<gateway>` (the client appends `/v1/messages`) | `x-api-key: sk-kd-…` or `Authorization: Bearer sk-kd-…` |

For the `model` field, use an **alias** (`smart`), a model id that any enabled provider lists (`gpt-4o-mini`), or an explicit **`providerId:model`** (`openrouter:deepseek/deepseek-chat`). `GET /v1/models` lists the aliases and models your key may use.

**curl**

```bash
curl https://<gateway>/v1/chat/completions \
  -H "Authorization: Bearer $KONDUIT_KEY" -H "Content-Type: application/json" \
  -d '{"model":"smart","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

**OpenAI SDK (Python / JS)**

```python
from openai import OpenAI
client = OpenAI(base_url="https://<gateway>/v1", api_key="sk-kd-...")
client.chat.completions.create(model="smart", messages=[{"role": "user", "content": "hi"}])
```

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'https://<gateway>/v1', apiKey: 'sk-kd-...' });
```

**Anthropic SDK**

```python
import anthropic
client = anthropic.Anthropic(base_url="https://<gateway>", api_key="sk-kd-...")
client.messages.create(model="smart", max_tokens=1024, messages=[{"role": "user", "content": "hi"}])
```

**Claude Code**

```bash
export ANTHROPIC_BASE_URL=https://<gateway>
export ANTHROPIC_AUTH_TOKEN=sk-kd-...          # or ANTHROPIC_API_KEY
export ANTHROPIC_MODEL=smart                   # any alias / model you configured
export ANTHROPIC_DEFAULT_HAIKU_MODEL=fast      # optional: the small/background model
claude
```

Claude Code asks for its own model names (for example `claude-sonnet-4-5-20250929`). Either set the `ANTHROPIC_*MODEL` variables above, or create aliases with those exact names. Requests routed to an Anthropic provider are passed through natively, so prompt caching, thinking blocks and server tools are preserved. Requests routed to any other provider are translated. `/v1/messages/count_tokens` returns an estimate.

**Cherry Studio / LobeChat / Open WebUI / Chatbox / Continue / Cline**

Add an "OpenAI" or "OpenAI-compatible" provider:
- API host / base URL: `https://<gateway>` (Cherry Studio) or `https://<gateway>/v1` (most others)
- API key: your `sk-kd-…` client key
- Models: press "fetch models" (it calls `/v1/models`) or type an alias.

Cherry Studio and others also offer an "Anthropic" provider type. Point it at `https://<gateway>` to use `/v1/messages`.

**Codex CLI / other OpenAI-style agents:** set `OPENAI_BASE_URL=https://<gateway>/v1` and `OPENAI_API_KEY=sk-kd-…`, or add a custom provider with that base URL in the agent's config.

Every response carries `x-konduit-provider`, `x-konduit-model` and `x-konduit-attempts` headers, so you can see where a request went.

---

## How routing works

1. **Resolve.** The requested model is matched as an alias first (aliases can nest, with cycles cut), then as `providerId:model`, then against every enabled provider that lists the model or accepts unlisted ones.
2. **Order.** Candidates are grouped into priority tiers, and a lower number goes first. Aliases use the order you wrote (`ordered`), or `smart` to reorder within tiers. Inside a tier, *smart* routing draws by weight × recent success rate × a latency factor (EWMA). Targets with an open circuit go to the end.
3. **Try.** For each candidate, Konduit asks its circuit breaker for permission and walks the key pool in round-robin order (weights repeat a key), skipping keys that are cooling down.
   - **429** → that key cools down (using `Retry-After` if present, otherwise `base × 2^(n-1)`, capped), and the next key is tried.
   - **401 / 403 / 402** → the key is parked for an hour, an alert is sent, and the next key is tried.
   - **5xx, timeout, network error, or a 200 with an error body** → the key cools down, the circuit records a failure, and the next **provider** is tried.
   - **404** → the next provider is tried.
   - **Other 4xx** → the error is returned as is. A bad request is not retried elsewhere.
   - Every `target#key` pair is tried at most once, and the total number of attempts is capped by *max hops* (default 6).
4. **Circuit breaker.** A target opens after N consecutive failures (default 3). After the open period (30 s by default, doubling on repeated failure up to a cap) it turns half-open and lets exactly one probe through. The probe closes the circuit if it succeeds and reopens it if it fails.
5. **Last resort.** If every circuit is open and every key is cooling down, the key whose cooldown ends soonest is tried once rather than failing outright.

Failover happens before the first byte goes to the client. Once a stream has started, a provider that fails mid-stream cannot be swapped out.

---

## Storage and usage accounting

All targets share one `Storage` interface (`src/core/storage.ts`):

| Adapter | Used by | Notes |
|---|---|---|
| `D1Storage` | Cloudflare | SQL tables `config_items`, `usage_hourly`, `kv_state` (`migrations/0001_init.sql`) |
| `SqliteStorage` | Node / Docker | Same SQL as D1, through `node:sqlite` |
| `RedisStorage` | Vercel, Netlify, Node | Upstash REST pipeline or `ioredis`. Hashes per kind, plus hourly usage hashes with `HINCRBY` and a TTL |
| `FileStorage` / `MemoryStorage` | Node / tests | JSON file (atomic rename) / in-memory |

**Usage is aggregated, not logged per request.** Each request adds to an in-memory counter keyed by *(UTC hour, client key, provider, model)*. Flushing does one **upsert** (`INSERT … ON CONFLICT DO UPDATE SET requests = requests + excluded.requests …`) per changed bucket. Serverless targets flush through `waitUntil` after each response, or after the stream ends. Node batches writes every few seconds. Row count therefore grows with *hours × keys × models*, not with traffic. Old buckets are pruned after the retention period (90 days by default).

Health state (cooldowns, circuits, latency) is kept in memory per isolate or process and is never written per request. With *Settings → Persist circuit/cooldown state* on, a snapshot is saved at most once a minute and restored on cold start.

---

## Backup and migration

**Settings → Backup & migration → Export JSON** downloads everything: providers with their full upstream keys, aliases, client keys (as hashes, so existing client keys keep working), and settings. On the new deployment, choose **Import JSON…**. *Replace* overwrites the configuration; *Merge* upserts item by item. *Export without secrets* blanks upstream keys and alert tokens, which is useful for sharing a configuration.

The same is available over the admin API:

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://old/admin/api/export > backup.json
curl -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     --data-binary @backup.json https://new/admin/api/import            # ?mode=merge to merge
```

---

## Security

- Upstream keys are **never returned in full** to the dashboard or admin API (only masked forms such as `sk-pro••••abcd`), except in the explicit backup export.
- Client keys are stored as **SHA-256 hashes** and shown once when created.
- The admin API requires `ADMIN_TOKEN`. Signing in exchanges it for an HMAC-signed session token that lasts 7 days, so the raw password is never kept in the browser. Repeated failed sign-ins from one IP are throttled.
- CORS on `/v1/*` is configurable. The admin API sends no CORS headers, so only the dashboard's own origin can use it.
- Telegram and Slack alert secrets are masked when read back.
- Upstream keys sit in plain text in *your* database (D1, Redis or SQLite), the same as any self-hosted gateway. Protect that account.

---

## Architecture

```
            OpenAI clients                Anthropic clients (Claude Code…)
                 │  /v1/chat/completions        │  /v1/messages
                 ▼                              ▼
     ┌──────────────────────── Konduit (Hono) ────────────────────────┐
     │  auth (client key) → limits (models / rpm / quota)             │
     │  resolve model (alias → provider:model → any provider)         │
     │  order (priority tiers · health · latency · weights)           │
     │  failover loop ── circuit breaker ── key pool rotation/cooldown│
     │  adapters: openai · openrouter · compatible · anthropic · gemini│
     │  converters: OpenAI ⇄ Anthropic ⇄ Gemini (req / resp / SSE)    │
     │  usage aggregator (hourly upserts) · alerts · admin API + SPA  │
     └───────────────┬──────────────────────────────┬─────────────────┘
                     │ Storage interface             │ fetch()
     D1 · SQLite · Upstash/Redis · file      OpenAI · Anthropic · Gemini · OpenRouter · relays
```

```
src/
  core/
    app.ts            HTTP routes (Hono), CORS, auth wrapper
    gateway.ts        engine: chat / messages / embeddings / models handlers
    router.ts         model resolution, ordering, key rotation, failover
    health.ts         circuit breakers, cooldowns, latency EWMA
    providers.ts      upstream request builders + response normalisers
    convert/          anthropic.ts (OpenAI⇄Anthropic), gemini.ts (OpenAI⇄Gemini)
    admin.ts          admin API
    usage.ts limits.ts alerts.ts config.ts stream.ts util.ts storage.ts types.ts wire.ts
    project.ts        PROJECT_NAME constant
  storage/            d1.ts sqlite.ts sql.ts redis.ts file.ts memory.ts
  targets/            cloudflare.ts node.ts edge.ts netlify.ts
  ui/index.html       dashboard (embedded into ui/generated.ts by scripts/embed-ui.mjs)
api/index.ts          Vercel Edge entry
migrations/           D1 schema
test/                 vitest suites (mocked upstreams)
```

---

## Development

```bash
npm install
npm test               # vitest: conversion, routing/failover/circuit, key rotation, storage adapters, HTTP
npm run typecheck      # tsc --noEmit
npm run build:all      # node bundle + wrangler dry-run + Netlify bundle + Vercel edge bundle check
npm run dev            # build and run the Node server on :8787
```

The dashboard is a single dependency-free HTML file, `src/ui/index.html`. `npm run embed-ui` regenerates `src/ui/generated.ts`, and every script runs it automatically.

---

## Limits and caveats

- **Failover happens before streaming starts.** A provider that fails mid-stream ends that stream.
- **Health and rate-limit state is per instance.** On Workers, Vercel and Netlify, each isolate keeps its own circuit, cooldown and rpm counters. That is fine for personal use; the counters are approximate across isolates.
- **Quotas are approximate.** Quota checks read the hourly buckets with a 30 s cache plus local counters, so a burst can overshoot slightly.
- **Netlify Edge** allows 50 ms of CPU per request. That is plenty for proxying, but very large non-streamed conversions could approach it.
- **Translation covers the common surface:** text, images, tools, streaming, usage and stop reasons. Provider-specific extras without an equivalent on the other side are dropped when translating (they pass through unchanged on native routes). Examples are Anthropic server tools, citations, and OpenAI `logprobs`.
- `/v1/messages/count_tokens` is an estimate (about 4 characters per token).

## License

[MIT](LICENSE)
