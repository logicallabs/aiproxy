# AI Proxy Reverse Proxy Server

This folder contains a lightweight Node.js reverse proxy server that forwards model-specific prompt payloads to Gemini, GitHub Models, OpenRouter, and DeepSeek.

The server also serves static files from this folder for `GET` requests.

## Dual-Runtime Port Status

This repo now includes a phased port toward dual runtime support:

- Node runtime for local development and DigitalOcean App Platform
- Cloudflare Worker runtime adapter

Implementation phases, scope, and checkpoints are documented in:

- `DUAL_RUNTIME_PORT_PLAN.md`

Current branch-level implementation status:

- Phase 1 complete: shared runtime-agnostic core modules under `src/core/`
- Phase 2 complete: Node adapter (`src/node/server.js`) and Worker adapter (`src/worker/worker.js`)
- Phase 3 complete: `wrangler.toml` has `dev` (default) and `production` environments with separate worker names and routes
- Phase 4 complete: full test matrix documented below

## What It Does

- Accepts `POST` requests from browser or test clients
- Forwards provider-shaped request bodies upstream
- Normalizes successful responses to `{ "text": "..." }`
- Normalizes upstream errors to `{ "error": "..." }`
- Handles CORS for browser clients

### Structured response format

Requests may include a top-level `responseFormat` object. The proxy removes this proxy-only field before forwarding it upstream and translates it to the provider's expected request field:

- `/api/gemprompt`: merges the object into `generationConfig`, preserving existing generation settings.
- `/api/ghprompt`, `/api/orprompt`, `/api/dsprompt`: forwards it as `response_format`.

The upstream response text is returned verbatim for structured output. A `null` value is stripped and treated as absent; other non-object values return `400`. Requests without `responseFormat` are forwarded byte-for-byte unchanged.

### Documentation tools

Studio declares `fetch_document(url, offset?)` and `search_docs(query)` using the provider's native tool format. Fetch allows HTTPS on `nuwebkit.models.numerus.app` and `my-xtndproxy.nuwebkit-xtnd.workers.dev`, plus `.nlogox` files under `www.netlogoweb.org/assets/modelslib/`. NetLogo files served as `application/octet-stream` must decode as UTF-8 text and begin with a model XML element. Fetch checks redirects and limits each document to 2 MiB and 15 seconds. It returns up to 24,000 UTF-16 code units per call, with `nextOffset` for continuing. Search performs keyword matching on the canonical API, guide, and model `reference.md` files, returning up to five source-linked excerpts; it does not search the NetLogo library. Documents are cached only during a single proxy request. Errors are returned to the model as tool results.

The proxy allows up to 20 tool-call rounds per request; each round can contain multiple calls. After the last round it disables further tool calls and asks the provider to return its progress, noting unverified changes. The response includes `toolLimitReached: true` when this happens; a provider that ignores the restriction or fails to respond still returns an error. For requests with `tools`, the proxy includes `toolCalls` alongside the final `text` or error, listing each executed tool's name and result. Document content in this trace is limited to a preview; the model receives the full requested page. An empty list means no calls were made. Tool exchanges are not retained across separate requests.

For `test_model` and `test_model_browser`, the trace includes, when all four code fields are strings, a `modelFingerprint`: SHA-256 of the UTF-8 JSON array `[project, main, patch, turtle]`. The smoke-test trace also includes `steps`. When the corresponding local test is authorized, the trace also returns those code fields as `testedModel` (up to 256 KiB) so Studio can compare them with the displayed draft. Studio keeps the tested code in conversation memory, does not include it in the metadata log or automatic follow-up evidence, and verifies its fingerprint before showing a diff. The proxy does not retain test results or model code across requests.

For testing, Studio's optional **Require a tool call** checkbox adds `requireToolCall: true` to the request. The proxy asks the provider to require a function call on the first response only, then restores the original tool-selection setting for subsequent responses. For Gemini, it also temporarily removes the JSON response format during the forced call and restores it afterwards, because Gemini rejects that combination. Providers or models that do not support this mode return an error.

### Browser-executed model tools

Studio can execute `test_model`, `test_model_browser`, and `run_rpl` in the user's browser. Neither the Worker nor the Node proxy runs Docker for requests using browser handoff; documentation tools continue on the proxy. The browser handles final-draft smoke tests and RPL state as well. Reloading the page cannot restore an in-memory RPL session. Results and model code sent to the proxy may also be sent to the configured AI provider. A completed test is not a correctness verdict.

The client sends its normal provider-shaped request with `clientTools: true`, the existing opt-ins (`enableLocalModelTests`, `enableBrowserModelTests`, and/or `rplSession`) and declared tools. When browser execution is needed, the proxy returns HTTP 200:

```json
{"clientToolCalls":[{"id":"call-id","name":"test_model","arguments":{}}],"continuation":{},"toolCalls":[]}
```

Treat `continuation` as opaque. Execute the calls sequentially, then POST to the **same provider endpoint** with `{"clientTools":true,"continuation":<continuation>,"clientToolResults":[{"id":"call-id","result":{...}}]}`. Do not send `responseFormat` or other original settings on this request. Repeat until the response contains final `text` or an `error`. Handoffs currently contain one call; native tool IDs and Gemini thought signatures are retained, and documentation calls run in their original order. Initial requests and continuations are each limited to 2 MiB, each result to 256 KiB, and the complete continuation request to 2 MiB + 256 KiB + 4096 bytes. Invalid IDs, malformed state, oversized results, and provider mismatches are rejected. Up to 20 **provider tool rounds**, eight smoke tests, four browser experiments, and twelve RPL commands are allowed per logical request. Multiple browser calls in one provider round produce separate handoffs, so the handoff count can exceed 20; these per-tool caps permit at most 24 handoffs for an unmodified continuation.

`requireModelTest`, `requireBrowserExperiment`, and `requireRplCall` retain their existing opt-in and first-call requirements. In particular, a required browser experiment must report at least one experiment with snapshots before final output is accepted. These checks do not prove that the claimed test ran or that it tested the final draft.

**Trust boundary:** Continuations and browser results are unsigned and client-controlled, not proof of remote trusted execution. The proxy keeps no session state or signing secret. Browser results never authorize server-side model execution; they are returned as provider tool results and traces. As with ordinary provider histories, a client can fabricate them. Do not use this protocol as an authorization or attestation mechanism.

Legacy clients that omit `clientTools` retain the Node-only Docker execution and loopback/exact-origin checks. Their optional images can still be built with `docker/model-test.Dockerfile`, `docker/browser-base.Dockerfile`, and `docker/browser-test.Dockerfile`; they are not required for Worker deployment or browser handoff. `MODEL_TEST_ORIGIN` and `DOCKER_BIN` apply only to that legacy Node mode.

## Runtime Requirement

- Node.js `>=18.0.0`

The project uses the built-in `node:test` runner and ESM imports, so older Node releases will fail to start the test suite.

## Environment Variables

The proxy uses these values:

- `GEMINI_API_KEY`
- `GITHUB_TOKEN`
- `OPENROUTER_API_KEY`
- `DEEPSEEK_API_KEY`
- `PORT` optional, defaults to `3000`
- `GEMINI_MODEL` Gemini model name used to build the Gemini upstream URL
- `GEMINI_URL` required Gemini upstream URL, typically defined in terms of `GEMINI_MODEL` and `GEMINI_API_KEY`
- `GH_URL` required GitHub Models upstream URL
- `OPENROUTER_URL` required OpenRouter chat-completions URL
- `DEEPSEEK_URL` required DeepSeek chat-completions URL

`start.sh` sources `.env` if it exists (fallback to legacy `.env.modelspecs`), exports the variables above, prompts for missing API keys, and starts `server.cjs`.

Use `.env.modelspecs.example` as the tracked template, then create your local `.env` with real credentials.

Template file:

```bash
cp .env.modelspecs.example .env
```

Example `.env.modelspecs.example`:

```bash
GEMINI_API_KEY=your_gemini_key
DEEPSEEK_API_KEY=your_deepseek_key
OPENROUTER_API_KEY=your_openrouter_key
GITHUB_TOKEN=your_github_token
GEMINI_MODEL="gemini-2.5-flash"
GEMINI_URL="https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}"
GH_URL="https://models.inference.ai.azure.com/chat/completions"
DEEPSEEK_URL="https://api.deepseek.com/chat/completions"
OPENROUTER_URL="https://openrouter.ai/api/v1/chat/completions"
PORT=3000
```

With that layout, the Gemini model name appears only once in the file, and `GEMINI_URL` is derived from it when the file is sourced by `bash`.

`.env` should stay untracked and contain your real keys. `.env.modelspecs.example` is the safe file to commit and document.

## How To Run (Local / Dev)

There are two ways to start the server locally. Both end up running `node server.cjs` — they differ only in how environment variables are supplied.

### Option A — via start.sh (recommended for local dev)

`start.sh` sources `.env` if it exists (fallback to `.env.modelspecs`), exports all required variables, and prompts interactively for any that are still missing (e.g. API keys). This is the easiest path when you do not want to export variables manually.

Run it directly:

```bash
bash start.sh
```

Or via npm:

```bash
npm run start:dev
```

If you want an explicit Node-side check before starting, use:

```bash
npm run node:check
npm run node:dev
```

The Node helper reads `.node.local.env` when present for machine-specific settings that should not be committed.

### Option B — via npm start (manual env management)

If your environment variables are already exported in your shell session (e.g. via your shell profile or a separate env tool), you can start the server directly without the shell script:

```bash
npm start
```

The server will fail to reach upstream providers if the required variables are not already set — there is no interactive prompt in this path.

The local machine needs all of the following before the Node helper can run cleanly:

- `node` available on PATH
- `.env` with provider credentials
- optional `.node.local.env` with Node/DO machine-specific overrides

## Cloudflare Worker

The Worker adapter uses the same API route contract as Node for `POST` endpoints. Browser handoffs need no Docker, Node executors, signing secret, or server session storage. Host Studio and its browser runner separately: the Worker does not serve static files.

Before using the Worker on a machine, run `npx wrangler login` once so Wrangler can authenticate with Cloudflare. The committed files intentionally stay generic; Cloudflare names, routes, account IDs, and zone details live in the untracked `.worker.local.env` file.

`wrangler.toml` is a public template. The restore script renders the actual Cloudflare values from `.worker.local.env`.
Worker deployments default to `gemini-3.8-flash` and a 240-second upstream timeout. Override these with `CF_GEMINI_MODEL` and `CF_UPSTREAM_TIMEOUT_MS` in `.worker.local.env` when deploying locally. The ignored `.env.modelspecs` configures the Node server, not deployed Workers.

| Environment | Worker name | Custom domain | Command |
|---|---|---|---|
| staging (default) | `CF_STAGING_WORKER_NAME` | `CF_STAGING_CUSTOM_DOMAIN` | `npm run worker:staging:deploy` |
| production | `CF_PROD_WORKER_NAME` | `CF_PROD_CUSTOM_DOMAIN` | `npm run worker:prod:deploy` |

> When you decide to cut over the public production domain to the Worker, update the values in your local `.worker.local.env` file, rerun `npm run worker:prod:deploy`, and change the DNS CNAME. No committed file needs to change for that cutover.

### First-time secret setup

Run once per environment. Secrets are stored in Cloudflare and never in `wrangler.toml`.

```bash
# Staging secrets (default)
npx wrangler secret put GEMINI_API_KEY --env staging
npx wrangler secret put GITHUB_TOKEN --env staging
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put DEEPSEEK_API_KEY

# Production secrets
npx wrangler secret put GEMINI_API_KEY -e production
npx wrangler secret put GITHUB_TOKEN -e production
npx wrangler secret put OPENROUTER_API_KEY -e production
npx wrangler secret put DEEPSEEK_API_KEY -e production
```

### Run Worker locally (emulated)

```bash
bash scripts/worker.sh dev
```

Wrangler runs the Worker on `http://127.0.0.1:8787` using a local runtime emulation layer. The script reads `.env` for API credentials and `.worker.local.env` for Cloudflare-specific names/routes.

The local machine needs all of the following before this can work:

- `npx wrangler login`
- `.env` with provider credentials
- `.worker.local.env` with Cloudflare account, zone, worker names, and routes
- DNS access to the relevant Cloudflare zone if you want the custom domain to resolve

### Deploy to Cloudflare

```bash
# Deploy to staging environment
npm run worker:staging:deploy

# Deploy to production environment
npm run worker:prod:deploy
```

### Branch-based deployment (primary)

Deployments are automated via GitHub Actions in `.github/workflows/deploy-workers.yml`.

- Push to `staging` branch deploys `aiproxy-staging`
- Push to `main` branch deploys `aiproxy`
- Manual trigger is available in Actions via `workflow_dispatch`

Set these repository settings before enabling the workflow:

- GitHub Secret: `CLOUDFLARE_API_TOKEN`
- GitHub Variable: `CF_ACCOUNT_ID`
- GitHub Variable: `CF_ZONE_NAME`
- GitHub Variable: `CF_STAGING_WORKER_NAME` (example: `aiproxy-staging`)
- GitHub Variable: `CF_STAGING_WORKER_ROUTE` (example: `aiproxy-staging.numerus.app/*`)
- GitHub Variable: `CF_PROD_WORKER_NAME` (example: `aiproxy`)
- GitHub Variable: `CF_PROD_WORKER_ROUTE` (example: `aiproxy-worker.numerus.app/*`)

Optional Slack notifications:

- GitHub Secret: `SLACK_DEPLOY_WEBHOOK_URL`

If `SLACK_DEPLOY_WEBHOOK_URL` is set, the workflow posts both success and failure deployment notifications to Slack.

### Custom domain DNS

Cloudflare route bindings in `wrangler.toml` do not create DNS records automatically. Each hostname needs a CNAME in your DNS zone:

| Name | Target | Proxy |
|---|---|---|
| `CF_STAGING_CUSTOM_DOMAIN` host | `CF_STAGING_WORKER_NAME.workers.dev` | Proxied |
| `CF_PROD_CUSTOM_DOMAIN` host | `CF_PROD_WORKER_NAME.workers.dev` | Proxied |

### Base URL

```text
http://localhost:3000
```

### Endpoints

- `POST /api/gemprompt`
- `POST /api/ghprompt`
- `POST /api/orprompt`
- `POST /api/dsprompt`

## Request And Response Contract

The proxy forwards the request body you send as-is to the upstream provider. It does not accept a generic `{ prompt, systemPrompt }` body.

Clients should therefore send provider-shaped JSON:

- Gemini clients send a Gemini `generateContent` style payload
- GitHub Models clients send a chat-completions style payload
- OpenRouter clients send a chat-completions style payload
- DeepSeek clients send a chat-completions style payload

Current examples live in these files:

- [/Users/rms/Sites/WY/aiproxy/test/chatmanagers.js](/Users/rms/Sites/WY/aiproxy/test/chatmanagers.js)
- [/Users/rms/Sites/WY/aiproxy/test/endpoints.js](/Users/rms/Sites/WY/aiproxy/test/endpoints.js)

Successful responses are normalized to:

```json
{ "text": "...model output..." }
```

Errors are normalized to:

```json
{ "error": "...message..." }
```

## Testing

The test suite has two layers and can target any runtime via `TEST_BASE_URL`.

### Test Matrix

| Layer | What it tests | Command | Prerequisites |
|---|---|---|---|
| Unit | Local logic, retry, history rollback | `npm test` | None |
| Live — Node local | Full proxy via local Node server | `npm run test:live` | `npm run start:dev` running |
| Live — Worker local | Full proxy via wrangler emulation | `TEST_BASE_URL=http://127.0.0.1:8787 npm run test:live` | `npm run worker:dev` running |
| Live — CF dev | Full proxy via deployed dev Worker | `TEST_BASE_URL=https://<CF_DEV_CUSTOM_DOMAIN> npm run test:live` | Worker deployed, DNS live |
| Live — CF prod | Full proxy via deployed prod Worker | `TEST_BASE_URL=https://<CF_PROD_CUSTOM_DOMAIN> npm run test:live` | Worker deployed, DNS live |
| Live — DO App | Full proxy via deployed DO App | `TEST_BASE_URL=https://<DO_APP_URL> npm run test:live` | DO App running |
| All local | Unit + Node live together | `npm run test:all` | `npm run start:dev` running |

### Unit Tests

```bash
npm test
```

No network required. Covers retry behavior, empty-response handling, rollback of failed user turns, and conversation-history updates. CI-safe.

### Live Integration Tests

```bash
# Node local (requires: npm run start:dev in another terminal)
npm run test:live

# Worker local emulation (requires: npm run worker:dev in another terminal)
TEST_BASE_URL=http://127.0.0.1:8787 npm run test:live

# Deployed Cloudflare dev Worker
TEST_BASE_URL=https://<CF_DEV_CUSTOM_DOMAIN> npm run test:live

# Deployed Cloudflare production Worker
TEST_BASE_URL=https://<CF_PROD_CUSTOM_DOMAIN> npm run test:live
```

Tests can skip individual providers when an upstream returns a transient overload (e.g. Gemini high demand).

### Run Unit + Node Live Together

```bash
npm run test:all
```

## Why The Tests Were Split

The original prompt test mixed two separate concerns:

- local request and conversation-state logic
- real external provider availability

That made failures ambiguous. A red test could mean broken local code, a stopped proxy, missing credentials, or upstream overload.

The split makes failures easier to interpret:

- unit tests answer: did local code break?
- live tests answer: does the full external system work right now?
