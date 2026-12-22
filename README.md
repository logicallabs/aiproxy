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

The proxy allows up to ten tool-call rounds per request; each round can contain multiple calls. After the tenth round it disables further tool calls and asks the provider to return its progress, noting unverified changes. The response includes `toolLimitReached: true` when this happens; a provider that ignores the restriction or fails to respond still returns an error. For requests with `tools`, the proxy includes `toolCalls` alongside the final `text` or error, listing each executed tool's name and result. Document content in this trace is limited to a preview; the model receives the full requested page. An empty list means no calls were made. Tool exchanges are not retained across separate requests.

For `test_model` and `test_model_browser`, the trace includes, when all four code fields are strings, a `modelFingerprint`: SHA-256 of the UTF-8 JSON array `[project, main, patch, turtle]`. The smoke-test trace also includes `steps`. When the corresponding local test is authorized, the trace also returns those code fields as `testedModel` (up to 256 KiB) so Studio can compare them with the displayed draft. Studio keeps the tested code in conversation memory, does not include it in the metadata log or automatic follow-up evidence, and verifies its fingerprint before showing a diff. The proxy does not retain test results or model code across requests.

For testing, Studio's optional **Require a tool call** checkbox adds `requireToolCall: true` to the request. The proxy asks the provider to require a function call on the first response only, then restores the original tool-selection setting for subsequent responses. For Gemini, it also temporarily removes the JSON response format during the forced call and restores it afterwards, because Gemini rejects that combination. Providers or models that do not support this mode return an error.

### Local model smoke tests

Studio's **Allow local model tests** option exposes `test_model` to the AI for that request. Only the Node server accepts the opt-in, and only from a loopback client with the exact Studio origin `http://localhost:3210`; the Worker and other origins cannot run models. If necessary, set `MODEL_TEST_ORIGIN` to the exact trusted local Studio origin before starting the proxy; only localhost, 127.0.0.1, and ::1 origins are accepted. The browser sends complete model code to the local proxy; tool results are returned to the AI provider. The metadata-only browser log does not store code or results.

Enable **Require model test** for requests that must execute a test. It sends `requireModelTest: true`, which requires local testing to be enabled and `test_model` to be declared. The proxy forces that named function on the first response (Gemini `ANY` with `allowedFunctionNames`, or OpenAI-compatible named `tool_choice`), then restores the original settings, including Gemini's JSON response format. Text-only and documentation-only first responses are rejected; a documentation call cannot satisfy this requirement. Studio also rejects missing test traces before accepting output, including from older proxies. Rejection preserves previous code and documentation. A required call may still report a failed or unavailable test; it does not guarantee a pass, final-code identity, or truthful interpretation by the AI. Existing result and exact-draft warnings still apply. The checkbox stays selected for subsequent sends until cleared; turning off local testing clears it. Requests without this option keep existing behavior.

Install and start Docker Desktop. From this repository, build the local image (adjust the NuWebKit path if needed):

```bash
PATH="$HOME/.docker/bin:$PATH" docker build --build-context nuwebkit=../numerus-nuwebkit/public/common -f docker/model-test.Dockerfile -t nuwebkit-model-test:local .
```

Rebuild when the NuWebKit runtime or runner changes. `DOCKER_BIN` may specify the Docker executable; otherwise the proxy uses `~/.docker/bin/docker` when present, then `docker` on PATH. Restart the local proxy and reload Studio after installing changes. The test container has no network or host mounts, runs as a non-root user with a read-only filesystem, a limited temporary filesystem, dropped capabilities, and CPU, memory, process, output, and 15-second execution limits. At most one test runs at a time; the proxy removes the container after execution or timeout.

The tool initializes supported cell/agent models with default input values, then runs 1–10 steps (default 5), reporting color counts and changes, agent counts and movement, and display values. It does not exercise browser UI, custom user interactions, or every possible project configuration. A completed test is not a correctness verdict; unsupported models and runtime errors are reported.

When local model tests are enabled, Studio also sends each complete generated code draft directly to the Node-only `/api/test-model` endpoint for an independent smoke test. This endpoint uses the same loopback and exact-origin restrictions, input limit, container isolation, and concurrency limit as `test_model`. Studio retains recent results in the current conversation and includes bounded evidence in follow-up requests to the AI provider. The user may also prepare a follow-up containing a failure and the exact draft. A final-draft test is separate from the AI's four-test request limit.

Snapshots include `centerAgents` and `centerColor` for the middle cell of an odd-sized Cartesian grid, or `null` when unavailable, plus `initialAgentsRemaining` by object identity. On a step error, completed snapshots are retained while the smoke status remains an error.

### Persistent browser RPL sessions

Studio can start a persistent RPL session using its displayed generated draft, or the Studio editor when no generated draft is displayed. Studio sends the four code sections directly to the local Node proxy; the AI supplies commands, not model source. The browser runtime enables `rcport` in its private Project copy. Its other support restrictions and Docker isolation are the same as the browser experiments below. A session is available only after the user starts it, and only to loopback requests with the configured exact Studio origin. A random session identifier is kept out of provider requests.

The `run_rpl` tool sends command streams to the existing interpreter. Commands are serialized and share model state across calls. Responses and commands are returned in the tool trace, including on later provider errors. A browser execution error or timeout closes the session; incomplete commands can time out. There is one session per local proxy, with five minutes of inactivity and fifteen minutes maximum lifetime; containers are removed on close or expiration. Starting a session does not depend on the independent smoke test.

Build the browser image as described below, then restart the local proxy and reload Studio after saving any work and conversations. Changes to the browser runner or NuWebKit runtime require rebuilding the browser image. Sessions cannot be restored after a page reload or proxy restart. Chromium's own sandbox is disabled inside Docker; Docker is the isolation boundary.

### One-shot browser experiments

Studio's **Require browser experiment** sends `requireBrowserExperiment: true`. It requires both local test permissions and a declared `test_model_browser` tool, and cannot be combined with `requireModelTest`. The proxy forces that named tool on the first response, restoring normal tool selection and Gemini's response format afterwards. A missing call, failed test, or completed result without experiment observations rejects the final report; the response retains tool evidence. Studio also checks the trace before accepting new code, documentation or provider history, preserving previous output when rejected. The requirement guarantees a completed experiment, not final-draft identity, coverage of every requested input, chart rendering or truthful interpretation by the AI.

The **Allow browser experiments** setting is checked by default and exposes `test_model_browser` to the AI when **Allow local model tests** is also enabled. It uses the same local-only authorization, input size limit, and single-test concurrency guard as the smoke tester. The AI can request up to two browser tests per response, each with up to three experiments of 0–10 steps. Each experiment restores input defaults, applies its slider/toggle overrides, initializes, and records actual input values and the first series of requested line charts. Chart values are rounded to three decimal places. Network and hex models, RAM, uploads, autoPreset, autorun, batch and disconnected configurations are not yet supported; chart rendering is not verified. The runtime copy enables the remote API, so its Project configuration is not byte-identical to the supplied draft.

Build both images from this repository, adjusting the NuWebKit path if needed:

```bash
docker build -f docker/browser-base.Dockerfile -t nuwebkit-browser-base:local .
docker build --build-context nuwebkit=../numerus-nuwebkit -f docker/browser-test.Dockerfile -t nuwebkit-browser-test:local .
```

Rebuild the second image after changing the NuWebKit runtime or browser runner. The browser container has no external network or host mounts, uses a non-root user and a read-only filesystem, drops capabilities, and has CPU, memory, process, output, and 60-second limits. Chromium's own sandbox is disabled inside this constrained Docker container; do not treat it as a separate security boundary. Restart the local proxy and reload Studio to use changes; save any unsaved Studio work and conversations first.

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

The Worker adapter uses the same API route contract as Node for `POST` endpoints. Static file serving is not supported in the Worker — it handles API routes only.

Before using the Worker on a machine, run `npx wrangler login` once so Wrangler can authenticate with Cloudflare. The committed files intentionally stay generic; Cloudflare names, routes, account IDs, and zone details live in the untracked `.worker.local.env` file.

`wrangler.toml` is a public template. The restore script renders the actual Cloudflare values from `.worker.local.env`.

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
npm run worker:dev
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
