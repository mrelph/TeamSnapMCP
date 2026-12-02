# TeamSnap MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that connects Claude to your TeamSnap account. Read and manage teams, rosters, events, availability, volunteer sign-ups, and team communications directly from Claude Desktop or CLI.

## Features

- **21 read tools** — teams, rosters, events, availability, locations, contacts, announcements, assignments, opponents, standings, stats, forums, calendars, and custom fields
- **8 write tools** — set RSVPs, create/update/cancel events, create and assign tracked items (snacks, volunteers, carpools), send team messages, and send broadcast email/push announcements
- **Safety rails on every write** — `preview: true` by default returns the payload without calling TeamSnap; destructive writes additionally require `confirm: true`; POST tools support an optional `idempotency_key`. See [Write Tools & Safety](#write-tools--safety).
- **Localized event times** — events always returned in their own timezone; optional viewer-timezone field for travel
- **Access-controlled** — OAuth 2.0 to TeamSnap; local tokens in an owner-only (`0600`) file; the AWS endpoint requires a bearer token on every request. See [Security](#security).
- **Flexible Deployment** — Run locally, on AWS Lambda, or on Cloudflare Workers

## Prerequisites

- Node.js >= 18
- A [TeamSnap Developer](https://developer.teamsnap.com) OAuth application (Client ID + Secret)

## Quick Start

### 1. Get TeamSnap OAuth Credentials

1. Go to [TeamSnap Developer Portal](https://developer.teamsnap.com)
2. Create a new application
3. Set the redirect URI (see deployment options below)
4. Note your **Client ID** and **Client Secret**

### 2. Choose Your Deployment

#### Option A: Local MCP Server

Best for development. Requires a tunnel (e.g., Cloudflare) for the OAuth callback.

```bash
git clone https://github.com/mrelph/TeamSnapMCP.git
cd TeamSnapMCP
cp .env.example .env   # Add your credentials
npm install
npm run build
```

Add to Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "teamsnap": {
      "command": "node",
      "args": ["/path/to/TeamSnapMCP/dist/index.js"],
      "env": {
        "TEAMSNAP_CLIENT_ID": "your-client-id",
        "TEAMSNAP_CLIENT_SECRET": "your-client-secret",
        "TEAMSNAP_REDIRECT_URI": "https://your-tunnel-url/callback"
      }
    }
  }
}
```

> **Tip:** Use `cloudflared tunnel --url http://127.0.0.1:8374` to create an HTTPS callback URL. The callback listener binds to IPv4 loopback only, so point the tunnel at `127.0.0.1` rather than `localhost`.

#### Option B: npx — not available

Earlier versions of this README suggested `npx -y teamsnap-mcp`. **Do not run that.** No package by that name (or `@teamsnap/mcp-server`) is published from this repository, so `npx` would download and execute whatever a third party registers under the name. Use Option A, or Option C with the wrapper run from your own checkout.

#### Option C: AWS Serverless

Deploy to AWS Lambda for a permanent HTTPS callback URL — no tunnels needed.

```bash
npm install && npm run build   # repository root: builds dist/wrapper.js, used below
cd aws
npm install
```

Set environment variables:

```bash
export AWS_ACCESS_KEY_ID=your-aws-key
export AWS_SECRET_ACCESS_KEY=your-aws-secret
export AWS_REGION=us-east-1
export TEAMSNAP_CLIENT_ID=your-client-id
export TEAMSNAP_CLIENT_SECRET=your-client-secret
export MCP_AUTH_TOKEN=$(openssl rand -hex 32)   # optional; generated and printed if unset
```

`MCP_AUTH_TOKEN` is the shared secret the Lambda requires on every `/mcp` request, and the wrapper needs the same value. How the deploy script picks it:

- If `MCP_AUTH_TOKEN` is exported, that value is used. Export a new one to rotate.
- Otherwise, on a redeploy, the token already on the Lambda is kept, so clients keep working.
- Otherwise (first deploy) one is generated. It is printed once if you are at a terminal; when output is captured (CI, a build log) it is not printed, and you read it from the Lambda's configuration instead.

Deploy:

```bash
node scripts/deploy.cjs
```

This creates:
- **API Gateway** — Permanent HTTPS endpoint
- **Lambda** — MCP server (Node.js 20, 256MB, 30s timeout)
- **DynamoDB** — Token storage; TTL on the `ttl` attribute cleans up pending sign-ins

Then configure Claude Desktop to use the **wrapper**, giving it the endpoint and the token:

```json
{
  "mcpServers": {
    "teamsnap": {
      "command": "node",
      "args": ["/path/to/TeamSnapMCP/dist/wrapper.js"],
      "env": {
        "TEAMSNAP_MCP_ENDPOINT": "https://your-api-id.execute-api.us-east-1.amazonaws.com/mcp",
        "TEAMSNAP_MCP_TOKEN": "the-MCP_AUTH_TOKEN-value"
      }
    }
  }
}
```

> **The API Gateway URL is public.** The bearer token is the only thing between the internet and your team's roster, parent contacts, and the ability to email the team as you. Treat it like a password, and redeploy with a new `MCP_AUTH_TOKEN` if it leaks.

##### Upgrading an existing AWS deployment

Earlier versions left `/mcp` open. Moving to this version changes several things at once:

- **Deploy to the region your existing stack is in.** `scripts/deploy.cjs` uses `AWS_REGION` and defaults to `us-west-2`; it does not read the region from your AWS profile. The old `aws/deploy.sh` always used `us-east-1`. If you run the script against a different region it builds a second stack there and leaves the original, still unauthenticated, running. The script prints the region it is using, says whether it is updating or creating the function, and stops if it finds an existing function in `us-east-1` while creating one in the default region. For any other region, check the output says "Updating the existing function".
- **Redeploy, then give the wrapper the token.** Add `TEAMSNAP_MCP_TOKEN` to the wrapper's environment; without it the wrapper exits at startup. If the token is wrong, the wrapper reports that the server rejected it.
- **Check which TeamSnap account is linked.** While `/mcp` was open, anyone who found the URL could have linked their own TeamSnap account in place of yours. The upgrade does not remove an account that is already linked. Run `teamsnap_auth_status` after upgrading; if the account is not yours, run `teamsnap_logout` and then `teamsnap_auth`.
- **A redeploy keeps what is already on the Lambda.** With nothing exported, the bearer token, `TEAMSNAP_CLIENT_ID` and `TEAMSNAP_CLIENT_SECRET` stay as they are. Export a value only to change it.
- **The deploying identity needs two more DynamoDB permissions:** `dynamodb:DescribeTimeToLive` and `dynamodb:UpdateTimeToLive` on the table, because the script now enables TTL.
- **Sign-in links issued before the upgrade stop working.** Run `teamsnap_auth` again if you had one pending.
- **If you deployed with the old `aws/deploy.sh`** (now removed): it stored credentials under a different key, so run `teamsnap_auth` once to link TeamSnap again. It also attached `AmazonDynamoDBFullAccess` to the Lambda role. The current script reuses an existing role without changing its policies, so detach that managed policy yourself and keep only the table-scoped inline policy.
- **`/auth` no longer exists.** Sign-in starts from the `teamsnap_auth` tool, which is behind the bearer token.

#### Option D: Cloudflare Workers (remote, OAuth sign-in)

A remote MCP server you can add to Claude as a custom connector, usable from web and mobile as well as desktop. Clients sign in with OAuth and only one GitHub account is let through, so there is no shared token to manage. See [`worker/README.md`](worker/README.md) for setup.

### 3. Authenticate

Tell Claude: **"Connect to TeamSnap"**

A browser window will open for OAuth login. Once you authorize, you're connected.

## Available Tools

| Tool | Description | Required args |
|------|-------------|---------------|
| `teamsnap_auth` | Connect to TeamSnap via OAuth (credentials from the server environment) | — |
| `teamsnap_auth_status` | Check connection status | — |
| `teamsnap_logout` | Disconnect | — |
| `teamsnap_list_teams` | List all your teams | — |
| `teamsnap_get_team` | Team details (sport, timezone, public site) | `team_id` |
| `teamsnap_get_roster` | Players + coaches with contact info, photos | `team_id` |
| `teamsnap_get_events` | Events with arrival/duration/uniform/localized times | `team_id` |
| `teamsnap_get_event` | One event, with inlined location | `event_id` |
| `teamsnap_get_location` | Field address, map link, parking notes | `location_id` or `event_id` |
| `teamsnap_get_availability` | Event RSVP status grouped | `event_id` |
| `teamsnap_get_member_availability` | One member's RSVPs across events | `member_id` |
| `teamsnap_get_contacts` | Parent/guardian contacts (email + phone) | `member_id` or `team_id` |
| `teamsnap_get_announcements` | Recent broadcast emails + alerts + messages | `team_id` |
| `teamsnap_get_assignments` | Snacks/volunteer/carpool sign-ups | `team_id` or `event_id` |
| `teamsnap_get_opponents` | Opponent catalog with head-to-head record | `team_id` |
| `teamsnap_get_results_and_standings` | Team record + division standings | `team_id` |
| `teamsnap_get_stats` | Team/member/event statistics | `team_id` |
| `teamsnap_get_forum_topics` | Team forum discussion topics | `team_id` |
| `teamsnap_get_forum_posts` | Posts in a forum topic | `topic_id` |
| `teamsnap_get_calendar_urls` | iCal/webcal feeds (all or games-only) | `team_id` |
| `teamsnap_get_custom_data` | League/team custom field values | `team_id` or `member_id` |
| `teamsnap_set_availability` | Set a member's RSVP for an event (preview by default) | `event_id`, `member_id`, `status` |
| `teamsnap_update_tracked_item_status` | Update a tracked-item status (preview by default) | `tracked_item_status_id`, `status` |
| `teamsnap_create_tracked_item` | Create a snack/volunteer/carpool tracked item (preview by default) | `team_id`, `name` |
| `teamsnap_assign_tracked_item` | Assign a tracked item to a member (preview by default) | `tracked_item_id`, `member_id` |
| `teamsnap_create_event` | Create a new event (preview by default) | `team_id`, `name`, `start_date` |
| `teamsnap_update_event` | Update or cancel an event; confirm required for cancel | `event_id`, `patch` |
| `teamsnap_send_team_message` | Post an in-app team message (preview by default) | `team_id`, `body` |
| `teamsnap_send_announcement` | Send an email/alert broadcast; confirm required to send | `team_id`, `channel`, `subject`, `body` |

### Availability Status Codes

The `teamsnap_get_availability` tool groups members into four categories based on the TeamSnap `status_code` field returned by the API:

| Status | Numeric code | String code | Meaning |
|--------|-------------|-------------|---------|
| `yes` | `1` | `"yes"` | Member marked as available |
| `no` | `0` | `"no"` | Member declined (not attending) |
| `maybe` | `2` | `"maybe"` | Member is uncertain |
| `noResponse` | null/absent | — | Member has not responded |

> **Note:** The numeric code `0` for "declined" is a falsy value in JavaScript. The server uses nullish coalescing (`??`) rather than the logical OR (`||`) operator when reading `status_code` to ensure that a numeric `0` is correctly categorized as "no" rather than silently falling through to "no response".

## Write Tools & Safety

Phase 2 added 8 write tools that can modify TeamSnap data. They follow consistent safety rails:

- **`preview: true` by default.** Every write tool returns the payload it *would* send without actually calling TeamSnap, so you can inspect first. Pass `preview: false` to commit.
- **`confirm: true` for destructive actions.** `teamsnap_send_announcement` always requires it; `teamsnap_update_event` requires it only when the patch sets `is_canceled: true`.
- **`idempotency_key` for POST tools.** Optional 60-second in-memory dedup cache keyed on the value you supply. Best-effort on Lambda (short function lifetime).
- **Re-authentication.** If you authenticated before Phase 2, your existing token has `read` scope only. Your first write will return `reauthentication_required` — just run `teamsnap_auth` again to get a `read write` token. Reads continue to work throughout.

### Example: preview → commit flow

```
You: "RSVP Mark as 'yes' for event 12345"
Claude (calls teamsnap_set_availability with defaults):
  { preview: true, would_patch: "availability 987", with: { status: "yes", status_code: 1, notes: null } }
You: "Looks right, do it"
Claude (calls teamsnap_set_availability with preview: false):
  { status: "yes", event_id: 12345, member_id: 67890, notes: null }
```

## Example Prompts

**Reading:**
- "What teams do I have in TeamSnap?"
- "Show me the roster for the Jr Kraken"
- "What games do we have scheduled this month?"
- "Who's available for Saturday's game?"
- "Who has declined Saturday's game?"

**Writing (preview first, commit second):**
- "Preview setting my RSVP to yes for Saturday's game" → inspect the payload → "Looks right, do it"
- "Create a snack sign-up called 'Post-game snacks' for next week's event"
- "Post a team message saying 'Uniforms this Saturday are white'"
- "Draft an announcement to the team about Sunday's rain-out — don't send it until I confirm"

## Architecture

```
Local Deployment:

  Claude Desktop <--stdio--> MCP Server (Node.js)
                                   |
                              TeamSnap API
                                   |
                         localhost:8374 (OAuth callback)


Cloudflare Workers Deployment:

  MCP client --OAuth + HTTPS--> Worker (/mcp) --> TeamSnap API
                                  |
                                 KV (OAuth grants, TeamSnap tokens)


AWS Deployment:

  Claude Desktop <--stdio--> Wrapper --HTTPS--> API Gateway
                                                     |
                                                  Lambda
                                                  |     |
                                            DynamoDB   TeamSnap API
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TEAMSNAP_CLIENT_ID` | Yes (local) | — | OAuth Client ID |
| `TEAMSNAP_CLIENT_SECRET` | Yes (local) | — | OAuth Client Secret |
| `TEAMSNAP_CALLBACK_PORT` | No | `8374` | Local OAuth callback port |
| `TEAMSNAP_REDIRECT_URI` | No | — | Override redirect URI (for tunnels) |
| `TEAMSNAP_MCP_ENDPOINT` | AWS wrapper only | — | API Gateway endpoint URL (must be `https://`) |
| `TEAMSNAP_MCP_TOKEN` | AWS wrapper only | — | Bearer token sent to the AWS endpoint; must equal the Lambda's `MCP_AUTH_TOKEN` |
| `MCP_AUTH_TOKEN` | AWS deploy / Lambda | generated | Shared secret (≥ 32 chars) the Lambda requires on every `/mcp` request. With it unset the Lambda refuses all MCP requests. |
| `TEAMSNAP_TIMEZONE` | No | — | Your personal ("viewer") timezone. Events are always localized to their own timezone first (from the API); if this variable is set to a different IANA zone, tools add a second `viewer` field so you can see both. Useful when traveling. |

## Security

What protects what:

- **Local credentials file** — `~/.teamsnap-mcp/credentials.json` holds your TeamSnap tokens *and* OAuth client secret. It is written `0600` (owner-only), and that file permission is the real protection. The contents are AES-256-GCM encrypted, but the key is derived from your username, so treat the encryption as obfuscation against casual reads, not as protection from anyone who can read the file as you.
- **Local OAuth callback** — listens on `127.0.0.1` only, for at most five minutes, and validates the OAuth `state` parameter.
- **Client secret never travels through chat** — `teamsnap_auth` takes no arguments; credentials come from the server's environment.
- **AWS endpoint** — every `/mcp` request must carry `Authorization: Bearer <MCP_AUTH_TOKEN>`; the Lambda refuses all MCP requests if no token is configured. The token is a single shared secret: anyone holding it has full use of the server.
- **AWS OAuth callback** — only completes a sign-in that `teamsnap_auth` started (an authenticated call) within the last 10 minutes. The pending record is consumed atomically, so a link works once, and its expiry is checked by the Lambda rather than left to DynamoDB's lazy TTL. The Lambda's code never logs the query string, and nothing from it is echoed unescaped. In DynamoDB the TeamSnap tokens and client secret are stored unencrypted at the application level (DynamoDB's own at-rest encryption applies).
- **Whoever completes a sign-in link is the account that gets linked.** The link is delivered through your MCP client, not bound to a browser. Don't forward it, and check `teamsnap_auth_status` afterwards to confirm the account is yours.
- **OAuth scope** — the full `read write` scope is requested from TeamSnap.
- **Write rails are advisory** — `preview` and `confirm` are arguments the model supplies, so they guard against accidents, not against a model that decides to pass `preview: false, confirm: true`. Keep your MCP client's per-call approval prompt enabled for the write tools.
- **The wrapper never retries tool calls** — only `tools/list` is retried, so a lost response can't turn into a duplicate announcement.

## Development

```bash
npm install       # Install dependencies
npm run build     # Compile TypeScript
npm run dev       # Watch mode
node dist/index.js      # Run local server
node dist/wrapper.js    # Run AWS wrapper
```

### AWS deployment

```bash
cd aws
npm install
npm run build           # Bundle with esbuild
node scripts/deploy.cjs # Deploy to AWS
```

## License

MIT
