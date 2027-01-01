# exercise-api

[![CI](https://github.com/calvinvillariza/exercise-api/actions/workflows/ci.yml/badge.svg)](https://github.com/calvinvillariza/exercise-api/actions/workflows/ci.yml)

Small Express + TypeScript API used to demonstrate Node.js concepts: the event loop, CPU-bound blocking, file I/O, in-memory caching, and WebSocket broadcasting via `EventEmitter`. Hardened with the baseline expected of a real service (health check, graceful shutdown, rate limiting, tests, lint/format, CI/CD) while staying scoped as a testing/portfolio project.

## Requirements

- Node.js 22+
- Docker (optional, for containerized runs)

## Setup

```bash
npm install
cp .env.example .env
```

## Running locally

```bash
npm run dev        # start with live-reload (ts-node-dev)
npm run build       # compile TypeScript to dist/
npm start           # run the compiled build (dist/server.js)
npm run lint         # ESLint
npm run format       # Prettier --write
npm run typecheck    # tsc --noEmit
npm test             # node:test, via tsx
```

## API

| Method | Path                                    | Description                                                                                                                                                                           |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/`                                     | Renders this README as an HTML page — the default view when visiting the deployed URL in a browser                                                                                    |
| GET    | `/healthz`                              | Health check: `{ status: "ok", uptime }`                                                                                                                                              |
| GET    | `/api/exercise/event-loop`              | Runs sync, timer, and microtask logs; prints them to the server console and returns the observed order, e.g. `{ order: ["1","4","3","2"] }`                                           |
| GET    | `/api/exercise/cpu-heavy`               | Runs a naive, synchronous prime count up to `?limit` (default 200000), blocking the event loop for the duration                                                                       |
| GET    | `/api/exercise/generic-constrain`       | Validates `?input` as a number in `[0, 150]`; returns `{ ok, value }` or `{ ok, error }`                                                                                              |
| GET    | `/api/exercise/file-io`                 | Copies `storage/big-file.txt` via naive buffering and via `.pipe()` streams, returning both durations                                                                                 |
| GET    | `/api/exercise/products/:id`            | Cache-aside product lookup: serves from the in-memory cache on hit, otherwise fetches from the (simulated 2s-latency) DB and caches the result for 30s                                |
| PUT    | `/api/exercise/products/:id`            | Updates a product directly in the DB and invalidates its cache entry                                                                                                                  |
| GET    | `/api/exercise/cache/debug-dump`        | Dumps the full in-memory cache store, including remaining TTL per key                                                                                                                 |
| POST   | `/api/exercise/ts-discriminated-union`  | Takes an `Order` body and demonstrates TypeScript narrowing a discriminated union (`status: "pending" \| "shipped"`) so `trackingNumber` is only accessible on the `"shipped"` branch |
| POST   | `/api/exercise/login`                   | Starts the OIDC demo flow: redirects to the mock IdP's `/authorize` endpoint with a fresh PKCE code challenge, `state`, and `nonce`                                                   |
| GET    | `/api/exercise/callback`                | OIDC redirect target: exchanges the auth code for tokens, verifies the ID token against the IdP's JWKS, and sets an httpOnly `session_id` cookie                                      |
| GET    | `/api/exercise/profile`                 | Protected page: reads the session cookie, calls the mock resource API with the stored access token, and renders the result                                                            |
| GET    | `/api/exercise/logout`                  | Clears the session cookie                                                                                                                                                             |
| GET    | `/api/exercise/salesforce/status`       | Connects to Salesforce (or the mock) and returns the remaining daily API quota; cached for 30s. Responds `502` with `{ connected: false, error }` on failure                          |
| GET    | `/api/exercise/salesforce/leads`        | Lists the 20 newest Leads (id, name, company, status, rating), cached for 30s. `?company=` filters by company name; searches aren't cached and are limited to 10/minute per IP        |
| GET    | `/api/exercise/salesforce/leads/limits` | The demo-request limits and what's left of them, so a form can show them before a visitor submits                                                                                     |
| POST   | `/api/exercise/salesforce/leads`        | Creates a Lead from `{ requestId, firstName?, lastName, company }`. Retrying with the same `requestId` (a UUID) never creates a duplicate                                             |
| POST   | `/api/exercise/salesforce/reset`        | Deletes the Leads created through this API and restores the demo-request limits. Open to everyone, 5 times per hour per visitor                                                       |
| GET    | `/storage/<filename>`                   | Serves static files placed in the `storage/` directory                                                                                                                                |

All `/api/exercise/*` routes are rate-limited (100 requests/minute per IP) — `cpu-heavy` and `file-io` are deliberately expensive, so this is a real abuse vector once the API is reachable publicly. `/healthz` is exempt, for use by container/orchestrator health probes.

Behind a proxy, every request arrives from the proxy's IP, so the limiter needs Express's `trust proxy` setting to see real client IPs. It's controlled by `TRUST_PROXY`:

- **On Render** (which sets `RENDER=true`): defaults to `1` (its load balancer).
- **Elsewhere:** defaults to `false`, so a client can't fake `X-Forwarded-For` to dodge the limit.
- **Override:** set `TRUST_PROXY` to `true`, `false`, or a hop count.

## WebSocket

The HTTP server also accepts WebSocket upgrades on the same port, e.g. `ws://localhost:8686`.

On connection, the server subscribes the client to an `EventEmitter` that broadcasts a simulated price update (`{ price, ts }`) every 500ms; each client receives updates tagged with its own `clientId`. On disconnect, the client's listener is removed from the emitter.

Every 3s the server logs the current `update` listener count, process heap usage, and total note-save calls to the console — useful for observing listener buildup/cleanup and memory behavior as clients connect and disconnect.

### Collaborative notes (in progress)

`src/services/note.service.ts` backs a small collaborative-notes demo over the same WebSocket connection, in-memory (no persistence):

- `{ type: "save", id, title, content, baseVersion, idempotencyKey }` — optimistic-concurrency write. If `baseVersion` doesn't match the server's current version, the client gets back a `"conflict"` response with the server's current content instead of overwriting it. A successful save broadcasts a `"note-updated"` message to every other connected client. `idempotencyKey` is cached so a retried request replays the original response rather than double-applying the write.
- `{ type: "get", noteId }` — fetches a note by id; responds with `{ type: "note", ... }` or `{ type: "not-found", id }`.

Still open: the client side of conflict resolution (what a client does with a `"conflict"` response) isn't wired up yet.

### Simulating client load

`external/websocket-simulate-client.js` connects the server to a real (non-browser) WebSocket client for observation, without needing a UI. It opens waves of 20 short-lived connections every 2s (each connection closes after 1s), so you can watch the server's listener-count/heap logs rise and fall as each wave connects and disconnects. This is a local dev/debugging tool only — it's not part of the API and is excluded from the Docker build (see `.dockerignore`).

By default it targets `ws://localhost:8686`; set `NODE_ENV=production` to point it at the live Render deployment (`wss://exercise-api-latest.onrender.com`) instead.

Run the server first, then in a separate terminal:

```bash
node external/websocket-simulate-client.js                    # local
NODE_ENV=production node external/websocket-simulate-client.js # live deployment
```

## SSO / OIDC demo

`/api/exercise/login` through `/api/exercise/profile` walk through a real OIDC authorization-code + PKCE flow end to end, backed by two standalone mock services in `external/`:

- `external/idp-server.js` — a mock Identity Provider (think Okta/Auth0). Implements `/authorize`, `/token`, and `/.well-known/jwks.json`, signs tokens with an RS256 key pair generated at startup, and auto-approves a fixed demo user (skips a real login UI, since the point of the exercise is the protocol, not a login form). Listens on port 4000.
- `external/resource-api-server.js` — a mock "real" backend API, entirely separate from the IdP. Verifies an access token's signature locally against the IdP's JWKS instead of calling back to the IdP on every request, then serves `/me`. Listens on port 5000.

`src/services/login.service.ts` holds the SP (service provider) side of the flow: PKCE/nonce tracking for in-flight logins and an in-memory session store, keyed by a `session_id` cookie.

Since the flow starts with a POST (`/login`), you can't just type the URL into a browser's address bar to try it — trigger it via a form/button, or from the browser devtools console:

```js
fetch("/api/exercise/login", { method: "POST" }).then(
  (r) => (location.href = r.url),
);
```

Run both mock services locally alongside the API, each in its own terminal:

```bash
node external/idp-server.js
node external/resource-api-server.js
npm run dev
```

### Configuration (env)

Every SSO URL comes from env and defaults to the local setup, so local runs need nothing set (see [`.env.example`](.env.example)):

At startup, the API and both mock services each log an `[env]` warning listing any variable that isn't set and the default used instead. With `NODE_ENV=production`, the API warns that those localhost defaults are probably wrong.

| Service                | Variable                     | Default                                              | Purpose                                                                                                                           |
| ---------------------- | ---------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| exercise-api           | `PUBLIC_URL`                 | `RENDER_EXTERNAL_URL`, else `http://localhost:$PORT` | This API's public URL; the redirect URI is `<PUBLIC_URL>/api/exercise/callback`. Over `https` the session cookie is also `Secure` |
| exercise-api           | `IDP_ISSUER`                 | `http://localhost:4000`                              | The IdP's public URL; must equal the IdP's own `IDP_ISSUER`                                                                       |
| exercise-api           | `IDP_BASE_URL`               | `IDP_ISSUER`                                         | Server-to-server IdP address (Docker Compose: `http://idp:4000`)                                                                  |
| exercise-api           | `RESOURCE_API_URL`           | `http://localhost:5000`                              | Mock resource API                                                                                                                 |
| idp-server.js          | `IDP_ISSUER`                 | `RENDER_EXTERNAL_URL`, else `http://localhost:$PORT` | Signed into every token's `iss`                                                                                                   |
| idp-server.js          | `SP_REDIRECT_URIS`           | `http://localhost:8686/api/exercise/callback`        | Comma-separated allowed redirect URIs                                                                                             |
| resource-api-server.js | `IDP_ISSUER`, `IDP_BASE_URL` | as above                                             | Which IdP's tokens to trust                                                                                                       |
| both mocks             | `PORT`                       | `4000` / `5000`                                      | Hosts like Render assign this                                                                                                     |

**Hosting the demo (e.g. Render).** Deploy the two mock services from the Dockerfile's `mocks` stage, each with its own start command (`node external/idp-server.js` / `node external/resource-api-server.js`), then set:

- IdP: `SP_REDIRECT_URIS=https://<api>.onrender.com/api/exercise/callback`
- resource API: `IDP_ISSUER=https://<idp>.onrender.com`
- exercise-api: `IDP_ISSUER=https://<idp>.onrender.com`, `RESOURCE_API_URL=https://<resource-api>.onrender.com`

The mock IdP generates a new signing key on every start. If it restarts (for example, after Render's free tier puts it to sleep), anyone logged in has to log in again.

## Salesforce demo

`GET /api/exercise/salesforce/status` connects to Salesforce server-to-server, using the OAuth 2.0 client credentials flow (no user or browser involved). By default it talks to a mock, `external/salesforce-server.js`, on port 4100:

```bash
node external/salesforce-server.js
npm run dev
curl http://localhost:8686/api/exercise/salesforce/status
```

What `src/services/salesforce.service.ts` demonstrates:

- **Token reuse:** one token serves every request, and concurrent requests without a token share a single token call.
- **Refresh on 401:** the token response doesn't say when it expires, so a `401` triggers one new token and one retry. To see it, run `curl -X POST http://localhost:4100/mock/expire-tokens`, wait 30s for the cached status to expire, and call the endpoint again.
- **SOQL injection:** the query endpoint has no bind parameters, so `?company=` is escaped before it goes into the query (`src/helpers/soql.helper.ts`).
- **Quota protection:** the plain list is cached, and searches have their own tighter rate limit, because every search uses up daily API quota.
- **Safe retries:** `POST /leads` upserts by an External ID (the client's `requestId`), so a retry after a timeout updates the same Lead instead of adding another.
- **Visible limits:** 5 demo requests per hour per visitor, and 20 per UTC day for everyone. `GET /leads/limits` shows what's left, every successful `POST` repeats it, and a `429` says when to try again. The daily count is read from Salesforce, so a restart doesn't reset it.
- **Live updates:** `src/services/leadStream.service.ts` subscribes to Lead changes (Change Data Capture) through Salesforce's gRPC Pub/Sub API. Browsers that send `{ "type": "watch-leads" }` over the WebSocket get `leads-live` and `leads-changed` messages, then reload the list. Messages carry no lead data. After a disconnect it reconnects and pages reload, so no replay position has to be stored.
- **Token privacy:** the token stays out of the shared cache, because `/cache/debug-dump` is public.

`POST /leads` needs a custom field on Lead in the org: type **Text(36)**, API name `External_Id__c`, with **Unique** and **External ID** ticked.

Live updates need a real org, with **Lead** selected under Setup → **Change Data Capture**. They stay off when using the mock.

To use a real org, set these (see [`.env.example`](.env.example)):

| Variable             | Default                          | Purpose                              |
| -------------------- | -------------------------------- | ------------------------------------ |
| `SF_LOGIN_URL`       | `http://localhost:4100`          | The org's My Domain URL              |
| `SF_CLIENT_ID`       | `mock-client-id`                 | External Client App consumer key     |
| `SF_CLIENT_SECRET`   | `mock-client-secret`             | External Client App consumer secret  |
| `SF_API_VERSION`     | `v66.0`                          | REST API version                     |
| `SF_PUBSUB_ENDPOINT` | `api.pubsub.salesforce.com:7443` | Pub/Sub API address for live updates |

### Code inside Salesforce (Apex)

[`salesforce/`](salesforce/) is a separate Salesforce CLI project, deployed to the org rather than with this API. `LeadTrigger` runs inside Salesforce whenever leads are inserted, and `LeadRatingService` sets **Rating** on demo requests: Hot if the company already has a lead, otherwise Warm. The mock copies this rule.

**Automatic deploy.** [`.github/workflows/salesforce.yml`](.github/workflows/salesforce.yml) runs when something in `salesforce/` changes:

- **Pull request to `main`:** compiles the Apex and runs its tests in the org, saving nothing.
- **Merge to `main`:** runs the same tests, then deploys only if they pass.

It logs in the same way the API does, so it needs the same three values as GitHub repository secrets. Each command asks for the value:

```bash
gh secret set SF_LOGIN_URL
gh secret set SF_CLIENT_ID
gh secret set SF_CLIENT_SECRET
```

**From your computer.** Useful for checking code before you push:

```bash
# Once: install the CLI and log in (opens a browser)
npm install --global @salesforce/cli
sf org login web --alias exercise --instance-url https://<your-domain>.my.salesforce.com

cd salesforce
# Check only: saves nothing
sf project deploy start --dry-run -o exercise -d force-app --test-level RunLocalTests
# Deploy
sf project deploy start -o exercise -d force-app --test-level RunLocalTests
```

To confirm a deploy, open Setup → **Apex Triggers** and check that `LeadTrigger` is active.

**Removing it.** Deleting the files and merging does not remove them from the org, because a deploy only adds and updates. This removes them from both the org and your local folder:

````bash
sf project delete source -o exercise -m ApexTrigger:LeadTrigger -m ApexClass:LeadRatingService -m ApexClass:LeadRatingServiceTest

**Cli Trigger Deploy**
```bash
cd salesforce
# Check only: compiles and runs the tests in the org, saves nothing
sf project deploy start --dry-run -o exercise -d force-app --test-level RunSpecifiedTests --tests LeadRatingServiceTest
# Deploy: same command without --dry-run
````

### Resetting the demo

```bash
curl -X POST http://localhost:8686/api/exercise/salesforce/reset
```

This deletes every Lead that has an `External_Id__c` (the ones created through this API) and restores the hourly and daily limits. Leads added directly in Salesforce are kept.

Anyone can call it, so visitors aren't stuck when the daily limit is used up. It's limited to 5 resets per hour per visitor, because looping create and reset would otherwise use up the org's daily API quota.

## Docker

### Production image

Builds a compiled, production-only image.

```bash
docker compose up --build
```

Serves on `http://localhost:8686`.

### Development (live-reload)

Builds a dev image, bind-mounts `src/` and `tsconfig.json`, and runs `npm run dev` inside the container so edits on the host trigger a restart.

```bash
docker compose -f docker-compose.dev.yml up --build
```

The runtime image carries a `HEALTHCHECK` that polls `/healthz`; `docker ps` will show the container as `healthy`/`unhealthy` accordingly.

## CI/CD

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push/PR to `main`:

- **test** — install, lint, typecheck, run the test suite, build
- **publish** — (only on push to `main`, once `test` passes) builds the `runtime` Docker stage and pushes it to [GitHub Container Registry](https://ghcr.io) as `ghcr.io/calvinvillariza/exercise-api:latest` and `:<commit-sha>`

[`salesforce.yml`](.github/workflows/salesforce.yml) checks and deploys the Apex code separately; see [Code inside Salesforce](#code-inside-salesforce-apex).

Everything runs on GitHub's own free infrastructure — Actions for CI/CD, GHCR for image hosting — no external account or paid service required. [`.github/dependabot.yml`](.github/dependabot.yml) keeps npm and Actions dependencies up to date on a weekly schedule.

This publishes a container image; it does not stand up a live, running deployment anywhere. Pulling and running the published image is a manual step:

```bash
docker pull ghcr.io/calvinvillariza/exercise-api:latest
docker run -p 8686:8686 -e PORT=8686 ghcr.io/calvinvillariza/exercise-api:latest
```

## Project structure

```
src/
  cache.ts                    # in-memory TTL cache (get/set/invalidate/debugDump)
  cache.test.ts                # unit tests for cache.ts
  config/env.ts                # environment variable loading + validation (PORT, NODE_ENV)
  controllers/                # request handlers
  db/product.ts                # in-memory "DB" of products with simulated latency
  helpers/result.helper.ts    # Result<T, E> combinators (e.g. mapResult)
  helpers/result.helper.test.ts
  helpers/lead.helper.ts       # validates a demo request
  middleware/leadLimits.ts     # demo-request, reset and search limits, and what visitors are told
  services/leadStream.service.ts # gRPC subscription to Lead changes, reconnects by itself
  services/leadWatch.service.ts # tells watching browsers that leads changed
  leads-cache.ts               # lead caching that never keeps a list from before a change
  ../salesforce/               # Apex trigger + tests that run inside Salesforce
  helpers/soql.helper.ts      # escapes user text for SOQL LIKE
  types/lead.ts                # Lead as returned by our API
  in-flight.ts                 # request coalescing (single-flight)
  in-flight.test.ts
  interfaces/IOrder.ts         # Order shape as a flat interface (contrasted with types/order.ts)
  middleware/errorHandler.ts  # centralized error handler
  routes/                     # route definitions
  services/login.service.ts   # SSO demo: PKCE/nonce tracking + in-memory sessions for the OIDC flow
  services/salesforce.service.ts # Salesforce client: token reuse, refresh on 401
  salesforce.test.ts           # runs the client and route against the mock Salesforce
  services/note.service.ts    # collaborative notes: idempotent, optimistic-concurrency save + broadcast
  types/note.ts                # Note type as a discriminated union (synced/dirty/saving/conflict/error)
  types/order.ts               # Order type as a discriminated union
  types/product.ts            # Product type
  types/result.ts             # Result<T, E> discriminated union type
  websocket.ts                 # WebSocket server: price update broadcast + collaborative notes protocol
  app.ts                      # express app setup (middleware, routes, health check)
  app.test.ts                  # supertest integration checks against app.ts
  server.ts                   # entrypoint, starts the HTTP server + WebSocket server, graceful shutdown
storage/                      # static files served at /storage (gitignored, .gitkeep only)
external/
  idp-server.js                # mock OIDC Identity Provider for the SSO demo (port 4000)
  resource-api-server.js       # mock resource API that verifies tokens from idp-server.js (port 5000)
  websocket-simulate-client.js # dev-only load-sim script, excluded from the Docker build
```
