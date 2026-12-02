#!/usr/bin/env node

/**
 * Local MCP stdio bridge for the AWS-hosted TeamSnap MCP server.
 * Allows Claude Desktop to use the remote MCP over stdio.
 *
 * Requires TEAMSNAP_MCP_ENDPOINT env var pointing to the API Gateway URL.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

function getEndpoint(): string {
  const endpoint = process.env.TEAMSNAP_MCP_ENDPOINT;
  if (!endpoint) {
    console.error("Error: TEAMSNAP_MCP_ENDPOINT environment variable is required");
    console.error("Set it to your AWS API Gateway endpoint, e.g.:");
    console.error("  https://your-api-id.execute-api.us-west-2.amazonaws.com/mcp");
    process.exit(1);
  }
  return endpoint;
}

function getToken(): string {
  const token = process.env.TEAMSNAP_MCP_TOKEN;
  if (!token) {
    console.error("Error: TEAMSNAP_MCP_TOKEN environment variable is required");
    console.error("Set it to the MCP_AUTH_TOKEN value your remote server was deployed with.");
    process.exit(1);
  }
  return token;
}

const AWS_MCP_ENDPOINT = getEndpoint();
const AWS_MCP_TOKEN = getToken();

if (!AWS_MCP_ENDPOINT.startsWith("https://")) {
  console.error("Error: TEAMSNAP_MCP_ENDPOINT must be an https:// URL (the bearer token is sent with every request)");
  process.exit(1);
}

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const FETCH_TIMEOUT_MS = 30000;

interface MCPResponse {
  jsonrpc: string;
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The remote server refused the bearer token. Retrying cannot help. */
class RemoteAuthError extends Error {
  constructor(status: number) {
    super(
      `The remote server rejected the bearer token (HTTP ${status}). ` +
        "Check that TEAMSNAP_MCP_TOKEN matches the MCP_AUTH_TOKEN on the deployed server."
    );
    this.name = "RemoteAuthError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callRemoteMCP(
  method: string,
  params?: unknown,
  { retry = false }: { retry?: boolean } = {}
): Promise<unknown> {
  let lastError: Error | undefined;
  // Only idempotent calls are retried. tools/call may be a write (send an
  // announcement, create an event): if the first attempt reached TeamSnap but
  // the response was lost, a blind retry would send it twice.
  const attempts = retry ? MAX_RETRIES : 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

      const response = await fetch(AWS_MCP_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${AWS_MCP_TOKEN}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method,
          params,
        }),
      });

      clearTimeout(timeoutId);

      // A refused token is not a cold start: the next attempt would be
      // refused too, so fail now with an error that says what to fix.
      if (response.status === 401 || response.status === 403) {
        throw new RemoteAuthError(response.status);
      }
      if (!response.ok) {
        throw new Error(`MCP request failed: ${response.status} ${response.statusText}`);
      }

      const data = await response.json() as MCPResponse;

      if (data.error) {
        throw new Error(data.error.message);
      }

      return data.result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      console.error(`Attempt ${attempt + 1}/${attempts} failed for ${method}: ${lastError.message}`);

      if (lastError instanceof RemoteAuthError) break;
      if (attempt < attempts - 1) {
        await sleep(RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }

  throw lastError;
}

const server = new Server(
  {
    name: "teamsnap-mcp",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  try {
    const result = await callRemoteMCP("tools/list", undefined, { retry: true }) as { tools: unknown[] };
    return result;
  } catch (error) {
    // A refused token must be visible to the user. An empty tool list would
    // look like a healthy server that simply has no tools.
    if (error instanceof RemoteAuthError) throw error;
    console.error("tools/list failed after retries:", error);
    return { tools: [] };
  }
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    const result = await callRemoteMCP("tools/call", { name, arguments: args });
    return result as { content: Array<{ type: string; text: string }> };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: `Error calling ${name}: ${message}. The call was not retried automatically; if this was a write, check TeamSnap before trying again.` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("TeamSnap MCP bridge connected to:", AWS_MCP_ENDPOINT);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
