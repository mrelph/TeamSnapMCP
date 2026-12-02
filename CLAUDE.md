# TeamSnap MCP Server

Model Context Protocol server exposing TeamSnap (teams, rosters, events, RSVPs, tracked items, announcements) as tools for Claude. TypeScript, ESM, Node >= 18. 21 read tools + 8 write tools.

## Commands

Root package (`@teamsnap/mcp-server`):
- `npm install`
- `npm run build` — `tsc`, emits to `dist/`
- `npm run dev` — `tsc --watch`
- `npm test` — `vitest run` (tests in `tests/**/*.test.ts`)
- `npm run test:watch` — `vitest`
- `npm start` — `node dist/index.js` (runs the stdio server)
- Run local server: `node dist/index.js`; AWS wrapper: `node dist/wrapper.js`

AWS package (separate, in `aws/`, run `npm install` there first):
- `npm run build` — esbuild bundles `src/lambda.ts` → `dist/lambda.js` (CJS, node20)
- Deploy: `node scripts/deploy.cjs` (README) — provisions DynamoDB + IAM + Lambda + API Gateway, and sets the Lambda's `MCP_AUTH_TOKEN` (from env, or generated and printed). Note: `aws/package.json`'s `deploy` script points at `scripts/deploy.js`; both files exist.

Worker package (separate, in `worker/`; run `npm install` at the root AND in `worker/`):
- `npm run typecheck` — `wrangler types && tsc --noEmit`
- `npm test` — Vitest inside workerd via `@cloudflare/vitest-plugin`; outbound fetch is mocked
- `npx wrangler dev` / `npx wrangler deploy`

## Architecture

- `src/index.ts` — entry point. Creates MCP `Server`, connects `StdioServerTransport`. Registers `ListToolsRequestSchema` (returns `tools`) and `CallToolRequestSchema` (dispatches via `handleToolCall`). Logs to stderr only (stdout is the MCP channel).
- `src/tools/index.ts` — the `tools` array: every tool's name, description, and JSON input schema. Adding a tool means editing this array AND the dispatch switch.
- `src/tools/handlers/index.ts` — `handleToolCall(name, args)` is one big `switch` mapping tool name → handler. Handlers live in `src/tools/handlers/*.ts` grouped by domain (auth, teams, roster, events, availability, assignments, announcements, opponents, stats, forum, meta).
- `src/api/` — `core.ts` (`TeamSnapCore.request`, Collection+JSON parsing, token refresh), `client.ts`, `endpoints.ts` (`API_BASE=https://api.teamsnap.com/v3`, `TOKEN_URL=https://auth.teamsnap.com/oauth/token`), `types.ts`.
- `src/auth/oauth.ts` — OAuth 2.0 flow. `src/utils/storage.ts` — local token store, written `0600`; AES-256-GCM with a key derived from USER + salt (obfuscation — the file mode is the real protection).
- `src/wrapper.ts` — thin stdio client that forwards to the AWS-hosted server via `TEAMSNAP_MCP_ENDPOINT`; has cold-start retry logic.
- `src/api/registry.ts` — the client proxy handlers import (`teamsnapClient`) plus `_setTeamSnapClient` and the `TeamSnapClientLike` interface. No Node-only imports. `src/api/client.ts` (file-backed) registers itself on import.
- `src/tools/handlers/data.ts` — `handleDataToolCall`: every tool except the three auth tools. `handlers/index.ts` adds local sign-in. Lambda and Worker use `data.ts` and implement auth themselves.
- `worker/` — Cloudflare Worker: `@cloudflare/workers-oauth-provider` in front of `/mcp`, GitHub sign-in restricted to the numeric `ALLOWED_GITHUB_ID`, TeamSnap tokens in KV. See `worker/README.md`.
- `aws/src/lambda.ts` — Lambda handler (HTTP/JSON-RPC over API Gateway), `dynamodb.ts` for token storage.

## Conventions

- ESM throughout (`"type": "module"`); relative imports use `.js` extensions even in `.ts` source (NodeNext resolution).
- `tsc` is strict. Keep tool schema in `tools/index.ts` and the handler switch in sync.
- Tests: Vitest, `pool: "forks"`, `globals: false` (import from `vitest`). `parity.test.ts` guards tool-list/handler parity.

## Gotchas

- **Three runtimes for the same tools:** local = stdio server (`index.ts`); AWS = stdio `wrapper.ts` → API Gateway → Lambda (JSON-RPC); Cloudflare = Worker (Streamable HTTP). Keep all three in mind when changing tool behavior.
- **Shared handlers must stay runtime-neutral:** nothing under `src/tools/handlers/` (except `auth.ts`), `src/api/core.ts`, `registry.ts`, or `endpoints.ts` may import `node:*` modules or `src/api/client.ts`, or the Worker bundle breaks. Import the client from `api/registry.js`.
- **Worker token storage is encrypted:** `worker/src/client.ts` must go through `worker/src/crypto.ts` (AES-256-GCM under the `TOKEN_ENCRYPTION_KEY` secret, KV key as AAD). Never write tokens to KV in plaintext, and never fall back to reading plaintext records.
- **Worker authorization is by numeric GitHub id, never username** (`worker/src/env.ts`), checked at sign-in and on every `/mcp` request.
- **Worker token refresh must never fail a linked account:** `KvTeamSnapClient.reconcile` adopts tokens another request stored for the same TeamSnap user and refuses a missing or different-account record. It never stores a response without an access token.
- **Worker requests never share a client:** `worker/src/mcp-handler.ts` runs each request inside `requestClient.run(...)` (AsyncLocalStorage) and the registry resolves the client from it. Do not call `_setTeamSnapClient` from the Worker.
- **Write-tool safety rails:** every write tool is `preview: true` by default (returns payload, no API call). `teamsnap_send_announcement` always needs `confirm: true`; `teamsnap_update_event` needs `confirm: true` only when `patch.is_canceled` is true. POST tools accept optional 60s in-memory `idempotency_key`. See `src/utils/writeSafety.ts`.
- **OAuth scope:** `read write` requested. Tokens issued before write support have `read` only → first write returns `reauthentication_required`; re-run `teamsnap_auth`.
- **Availability status codes:** TeamSnap `status_code` uses numeric `0` for "no" (falsy). Use `??`, never `||`, when reading it.
- **Local OAuth callback** needs an HTTPS redirect (tunnel, e.g. cloudflared) on port `8374` (`TEAMSNAP_CALLBACK_PORT`); AWS deploy gives a permanent API Gateway callback instead.
- **AWS region:** `deploy.cjs` defaults to `us-west-2` (`AWS_REGION` overrides); README examples show `us-east-1`, and the removed `deploy.sh` always used it. The script refuses to create a stack in the default region while a function exists in `us-east-1`. Confirm the region before deploying.
- **AWS `/mcp` requires a bearer token:** `aws/src/lambda.ts` rejects requests without `Authorization: Bearer $MCP_AUTH_TOKEN` and fails closed if the variable is unset; `wrapper.ts` sends `TEAMSNAP_MCP_TOKEN`. Never add an unauthenticated route that reaches `handleTool`.
- **The client proxy binds methods:** `teamsnapClient` forwards to the registered client and binds functions to it. Returning them unbound makes `this` the proxy, and assignments (reload, logout) silently miss the real client.
- **AWS pending sign-ins** are consumed with a delete that returns the old row (`consumePendingAuth`) and expire by an explicit check; do not go back to get-then-delete or rely on DynamoDB TTL timing.
- **Never retry `tools/call` in the wrapper** — it may be a write; only `tools/list` is retried, and a 401/403 is never retried. The logic is in `src/utils/remoteCall.ts` (tested); `packages/mcp-client/src/index.ts` carries a hand-kept copy, so change both.
- **AWS deploy decisions live in `aws/scripts/deploy-lib.cjs`** (token choice, Lambda env, what is printed), shared by `deploy.cjs` and `deploy.js` and tested in `tests/aws/deploy-lib.test.ts`. A redeploy must carry over the Lambda's existing env; `UpdateFunctionConfiguration` replaces the whole set.
- **Escape anything reflected into HTML** (`src/utils/html.ts`) and never log callback query strings (they carry the OAuth code).
- **Not published to npm:** neither `teamsnap-mcp` nor `@teamsnap/mcp-server` exists on the registry. Don't document `npx` installs for them.
- **Secrets** come only from env (`TEAMSNAP_CLIENT_ID`, `TEAMSNAP_CLIENT_SECRET`, etc.). `.env` and `aws/.env` are gitignored; never commit them.

## Env vars

`TEAMSNAP_CLIENT_ID`, `TEAMSNAP_CLIENT_SECRET` (required local), `TEAMSNAP_CALLBACK_PORT` (default 8374), `TEAMSNAP_REDIRECT_URI` (tunnel override), `TEAMSNAP_MCP_ENDPOINT` + `TEAMSNAP_MCP_TOKEN` (wrapper→AWS), `MCP_AUTH_TOKEN` (Lambda), `TEAMSNAP_TIMEZONE` (viewer tz). See `.env.example`.
