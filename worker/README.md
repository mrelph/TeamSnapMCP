# TeamSnap MCP on Cloudflare Workers

The same 29 tools as the local server, served as a remote MCP server (Streamable HTTP) that you can add to Claude as a custom connector and use from the web, desktop and mobile apps.

Unlike the AWS deployment, there is no shared secret to copy around. MCP clients sign in with OAuth, the sign-in is completed with GitHub, and only one GitHub account (yours) is let through.

```
MCP client ──OAuth 2.1──▶ Worker ──GitHub sign-in──▶ is it ALLOWED_GITHUB_ID?
                            │
                            └─ /mcp (bearer token issued by this Worker) ──▶ TeamSnap API
```

> **Status:** deployed and used end to end once: added to Claude as a custom connector, signed in through GitHub, linked to TeamSnap, and read live team data. The write tools have not been exercised against the live TeamSnap API from this deployment. The test suite runs in the Workers runtime with GitHub and TeamSnap mocked.

## What you need

- A Cloudflare account, and Node.js 20 or newer
- A GitHub OAuth App (to prove it's you)
- A TeamSnap OAuth application (to reach your teams)

## Set up

1. **Install.** The Worker bundles the shared handlers from the repository root, so install both:

   ```sh
   npm install            # repository root
   cd worker && npm install
   ```

2. **Choose the URL.** By default the Worker is served at `https://teamsnap-mcp.<your-subdomain>.workers.dev`; your subdomain is shown under *Workers & Pages* in the Cloudflare dashboard. This is `PUBLIC_URL` below. Access tokens are bound to `<PUBLIC_URL>/mcp`, so changing it later signs every client out.

3. **Create a GitHub OAuth App** (GitHub → Settings → Developer settings → OAuth Apps). Set the *Authorization callback URL* to `<PUBLIC_URL>/callback/github`. Note the client ID and generate a client secret. The app requests no scopes; it only learns your username.

4. **Create a TeamSnap application** at the TeamSnap developer portal with the redirect URI `<PUBLIC_URL>/callback/teamsnap`. Note the client ID and secret.

5. **Edit `wrangler.jsonc`:** set `PUBLIC_URL` (no trailing slash) and `ALLOWED_GITHUB_ID`, the numeric id of your GitHub account. Find it in the `id` field at `https://api.github.com/users/<your-username>`, or with `gh api user --jq .id`. Optionally set `GITHUB_LOGIN_HINT` to your username so the consent page can show which account to use.

6. **Deploy, then add the secrets.** There are five: the two OAuth apps' credentials and a key that encrypts your TeamSnap tokens at rest.

   ```sh
   npx wrangler deploy
   openssl rand -base64 32          # make the encryption key; keep a copy of it
   scripts/seed-secrets.sh          # prompts for each of the five values
   ```

   Or by hand, which is all the script does:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put TEAMSNAP_CLIENT_ID
   npx wrangler secret put TEAMSNAP_CLIENT_SECRET
   npx wrangler secret put TOKEN_ENCRYPTION_KEY
   ```

   If you keep secrets in 1Password, see [Seeding from 1Password](#seeding-from-1password-optional).

   The first deploy creates the two KV namespaces (Wrangler 4.45 or newer provisions bindings that have no `id`). Until every setting is present the Worker answers every request with `Server is not configured: Missing configuration: …`; it never runs with an empty allowlist or without an encryption key.

7. **Connect a client.** Add `<PUBLIC_URL>/mcp` as a custom connector in Claude (or `claude mcp add --transport http teamsnap <PUBLIC_URL>/mcp`). You'll see this Worker's consent page, then GitHub.

8. **Connect TeamSnap.** Ask Claude to "connect to TeamSnap". The `teamsnap_auth` tool returns a link; open it, approve, and you're done. `teamsnap_auth_status` confirms it.

## Configuration

| Name | Kind | Purpose |
|------|------|---------|
| `PUBLIC_URL` | var | The Worker's origin, `https://…`, no path. |
| `ALLOWED_GITHUB_ID` | var | Numeric id of the one GitHub account allowed to sign in. |
| `GITHUB_LOGIN_HINT` | var, optional | Username shown on the consent page. Display only; never used to authorize. |
| `TEAMSNAP_TIMEZONE` | var, optional | Viewer timezone for event times (IANA name). |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secret | The GitHub OAuth App. |
| `TEAMSNAP_CLIENT_ID`, `TEAMSNAP_CLIENT_SECRET` | secret | The TeamSnap application. |
| `TOKEN_ENCRYPTION_KEY` | secret | 32 random bytes, base64. Encrypts the TeamSnap tokens stored in KV. |
| `OAUTH_KV` | KV | OAuth clients, grants and tokens. Managed by `@cloudflare/workers-oauth-provider`; tokens are stored as hashes. |
| `TEAMSNAP_KV` | KV | Your TeamSnap access and refresh tokens (`creds:<github id>`, encrypted) and ten-minute pending sign-ins (`pending:<state>`, which hold no secret). |

## Seeding from 1Password (optional)

1Password can be the place you keep the five values. It is only a source for `seed-secrets.sh`: the Worker never contacts it, and nothing breaks if you stop using it.

1. Create an item with one field per secret, each field named exactly as the secret: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `TEAMSNAP_CLIENT_ID`, `TEAMSNAP_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`. For the last one, store the output of `openssl rand -base64 32`.
2. Sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`), then:

   ```sh
   scripts/seed-secrets.sh --op-item "op://<vault>/<item>"
   ```

The script reads and checks every value before pushing any, pipes each one to `wrangler secret put` on stdin, and prints only the names. The five uploads are separate, so if one fails partway the script says which secrets were updated and which were not; run it again once the cause is fixed. `--only <NAME>` pushes a single secret, for rotation. `--no-op` forces the prompts even when `OP_ITEM` is set.

## Upgrading from a version that used `ALLOWED_GITHUB_LOGIN`

Set `ALLOWED_GITHUB_ID`, deploy, then remove the connector from your MCP client and add it again. Grants issued by the older version do not carry the numeric id, so their tokens are refused with a 403 until you sign in afresh. The same applies after changing `ALLOWED_GITHUB_ID`. TeamSnap stays linked only if the stored tokens were already keyed by the same id; otherwise run `teamsnap_auth` once.

## Rotating the encryption key

Cloudflare never shows a secret back to you, so your copy of `TOKEN_ENCRYPTION_KEY` is the only one. If you replace it (or lose it and set a new one), the stored TeamSnap tokens no longer decrypt. The Worker treats that as "not connected": run `teamsnap_auth` once to link TeamSnap again. Nothing else is affected, and no data in TeamSnap is touched.

## Security model

- **`/mcp` is unreachable without a token this Worker issued.** `OAuthProvider` answers everything else on that route with `401` and a pointer to the OAuth metadata. No other route reaches a tool.
- **Only one GitHub account gets a token, identified by its numeric id.** The check runs at sign-in and again on every `/mcp` request, so changing `ALLOWED_GITHUB_ID` cuts off tokens issued earlier. The id is used instead of the username because a username can be renamed, and a released name can be registered by someone else; the id never changes hands. Renaming your own account changes nothing here.
- **Consent comes before GitHub.** Any MCP client can register itself, so the consent page shows where access will be sent and is bound to your browser by cookie; an approval posted from elsewhere is refused, as is a GitHub callback arriving in a different browser. Read the page before clicking Allow: a link to `/authorize` that you did not start is someone asking for access to your team.
- **TeamSnap linking starts from an authenticated tool call, and whoever completes the link is the account that gets linked.** `/callback/teamsnap` only accepts a single-use state that `teamsnap_auth` issued in the last ten minutes. That state travels through your chat, not a browser cookie, so it cannot be tied to your browser: treat the link like a password until you've used it, don't forward it, and check `teamsnap_auth_status` afterwards to confirm the linked account is yours. Workers KV has no atomic read-and-delete, so two callbacks arriving at the same instant with the same state could both be processed; each would still need its own valid TeamSnap authorization code.
- **What is stored where.** The client secrets and the encryption key are Worker secrets, which Cloudflare stores encrypted and never displays again. TeamSnap access and refresh tokens are in `TEAMSNAP_KV`, encrypted by the Worker with AES-256-GCM under `TOKEN_ENCRYPTION_KEY` before they are written. Each ciphertext is bound to its KV key, so it can't be copied onto another record, and a record that fails to authenticate (including a plaintext one planted in KV) is ignored. Reading the KV namespace alone therefore reveals no tokens; someone would also need the Worker secret, which means being able to deploy code to the Worker. The GitHub token is used once to read your username and discarded.
- **Nothing sensitive is logged or echoed by the Worker's code.** It never logs callback query strings, upstream error bodies are not shown, and every value rendered into HTML is escaped. `wrangler.jsonc` also keeps the callback URLs, which carry single-use codes, out of Cloudflare's logs in two ways: `redact_query_string` strips query strings from logged and traced request URLs, and invocation logs (one entry per request URL) are off. If you change either setting, check what your logs retain. Every page, including the consent page, is served with a policy that forbids scripts and framing.
- **The write rails are still advisory.** `preview` and `confirm` are arguments the model sets. Keep per-call approval turned on for the write tools in your MCP client.

## Limits

- **Single user.** The configuration accepts exactly one account id. Each request gets its own TeamSnap client (resolved through `AsyncLocalStorage`), so supporting more accounts would be a configuration and review exercise, not a rewrite; it is not offered today.
- **`idempotency_key` is best-effort.** The 60-second dedup cache lives in memory in one isolate; a retry may land on another.
- **Client registration is open.** Any MCP client can register at `/oauth/register` (that is how Claude connects). Registering grants nothing by itself, but it does write to `OAUTH_KV`; unused registrations expire after 90 days.
- **Full `read write` TeamSnap scope**, as in the other deployments.
- **Concurrent token refresh is not coordinated.** Two requests that both find the TeamSnap token expired will both refresh it. The one that finishes second sees that the stored tokens changed for the same TeamSnap account and carries on with those, whether TeamSnap accepted or refused its own refresh. How TeamSnap treats two refreshes of one token has not been tested against the live service; if a tool reports `reauthentication_required` while you are linked, run it again, and `teamsnap_auth` if it persists.
- **The refresh guard is best effort.** Before saving, a refresh re-reads the stored record and does not write over a disconnect or a link to a different account. Workers KV has no compare-and-set and its reads can lag a recent write, so a disconnect made at almost the same moment can still be overwritten.
- **Anonymous requests write to KV.** `/oauth/register` and `/authorize` each store a record before anyone has signed in. On the Workers Free plan (1,000 KV writes a day), enough of them would stop sign-in, token refresh and TeamSnap linking until the next day. A rate-limiting rule on those two paths is the fix if it matters to you.
- **`/mcp` answers POST only.** The server is stateless, so `GET` and `DELETE` get 405.

## Develop

```sh
cp .dev.vars.example .dev.vars   # fill in, never commit
npx wrangler dev --var PUBLIC_URL:http://localhost:8787 --var ALLOWED_GITHUB_ID:<your numeric id>
npm run typecheck
npm test                          # runs in workerd; outbound requests are mocked
```

For local sign-in, register `http://localhost:8787/callback/github` and `http://localhost:8787/callback/teamsnap` as additional callback URLs on the two OAuth apps (TeamSnap may require HTTPS; if so, test against a deployed Worker).

## Layout

| File | What it does |
|------|--------------|
| `src/index.ts` | Builds the `OAuthProvider`: `/mcp` is protected, everything else goes to the default handler. |
| `src/default-handler.ts` | Consent page, `/callback/github`, `/callback/teamsnap`. |
| `src/mcp-handler.ts` | The MCP server: tool list, the three auth tools, and delegation to the shared handlers. |
| `src/client.ts` | TeamSnap client and token storage on KV. |
| `src/crypto.ts` | AES-256-GCM encryption for values stored in KV. |
| `scripts/seed-secrets.sh` | Pushes the Worker secrets, from prompts or from 1Password. |
| `src/github.ts` | GitHub sign-in (PKCE) and the username lookup. |
| `src/teamsnap-link.ts` | Linking a TeamSnap account. |
| `src/env.ts` | Settings and their validation. |
| `src/pages.ts` | The HTML pages. |
