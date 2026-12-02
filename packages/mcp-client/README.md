# teamsnap-mcp

Local stdio bridge for the [TeamSnap MCP Server](https://github.com/mrelph/TeamSnapMCP) running on AWS Lambda. Lets Claude Desktop (or any MCP-compatible client) talk to the remote server with zero local setup beyond Node.js.

> **Not published to npm.** Do not run `npx teamsnap-mcp`: no such package is published from this repository, so npx would execute whatever a third party registers under that name. Build and run this bridge from your own checkout.

## Quick Start

```bash
cd packages/mcp-client
npm install
npm run build
```

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "teamsnap": {
      "command": "node",
      "args": ["/path/to/TeamSnapMCP/packages/mcp-client/dist/index.js"],
      "env": {
        "TEAMSNAP_MCP_ENDPOINT": "https://your-api-id.execute-api.us-east-1.amazonaws.com/mcp",
        "TEAMSNAP_MCP_TOKEN": "the-MCP_AUTH_TOKEN-value"
      }
    }
  }
}
```

Restart Claude Desktop. The bridge connects automatically.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `TEAMSNAP_MCP_ENDPOINT` | Yes | Full `https://` URL of the AWS API Gateway MCP endpoint |
| `TEAMSNAP_MCP_TOKEN` | Yes | Bearer token for the endpoint; must equal the Lambda's `MCP_AUTH_TOKEN` |

## How It Works

`teamsnap-mcp` runs as a local stdio MCP server. It receives JSON-RPC requests from Claude Desktop over stdin, forwards them to your AWS Lambda endpoint via HTTPS, and pipes responses back over stdout. Every request carries `Authorization: Bearer $TEAMSNAP_MCP_TOKEN`. `tools/list` is retried (3 attempts with backoff) to ride out Lambda cold starts; `tools/call` is never retried, because a retried write could send an announcement twice.

### Authentication in AWS Mode

Because there is no local process to open a browser window, the `teamsnap_auth` tool in AWS mode returns a URL for you to open manually. After visiting the URL and completing the OAuth flow, use `teamsnap_auth_status` to confirm the connection.

### Availability / RSVP Data

The `teamsnap_get_availability` tool returns member RSVP status grouped into four buckets: `yes`, `no`, `maybe`, and `noResponse`. TeamSnap represents a declined response with the numeric status code `0`. The server correctly handles this using nullish coalescing so that a numeric `0` is categorized as "no" rather than "no response".

## Write Tools

In addition to 21 read tools, the server exposes 8 write tools: `teamsnap_set_availability`, `teamsnap_update_tracked_item_status`, `teamsnap_create_tracked_item`, `teamsnap_assign_tracked_item`, `teamsnap_create_event`, `teamsnap_update_event`, `teamsnap_send_team_message`, and `teamsnap_send_announcement`.

Every write tool has `preview: true` by default — the first call returns the payload that *would* be sent to TeamSnap without actually sending it, so you can inspect before committing. Pass `preview: false` to execute the write. Destructive writes (sending announcements, cancelling events) additionally require `confirm: true`.

### Re-authentication on upgrade

If you authenticated before the write tools shipped, your token has `read` scope only. Your first write will return a `reauthentication_required` error — run `teamsnap_auth` again to get a `read write` token. Reads continue to work throughout.

## Related

- [TeamSnap MCP Server](https://github.com/mrelph/TeamSnapMCP) — Full project with local and AWS deployment options, including the complete Write Tools & Safety reference
