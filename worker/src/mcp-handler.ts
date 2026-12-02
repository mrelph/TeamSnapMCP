import { AsyncLocalStorage } from "node:async_hooks";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { _setTeamSnapClientResolver } from "../../src/api/registry.js";
import { handleDataToolCall } from "../../src/tools/handlers/data.js";
import { tools as sharedTools } from "../../src/tools/index.js";
import { KvTeamSnapClient, clearTokens, loadTokens } from "./client.js";
import { isAllowedId, type AuthProps, type Config, type Env } from "./env.js";
import { beginTeamSnapLink } from "./teamsnap-link.js";

/**
 * The TeamSnap client for the request being served. The shared handlers reach
 * their client through a module-level proxy; resolving it from here, instead of
 * registering one instance, means a request can only ever see the client that
 * was built for it, however requests interleave in the isolate.
 */
export const requestClient = new AsyncLocalStorage<KvTeamSnapClient>();
_setTeamSnapClientResolver(() => requestClient.getStore());

const text = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});

/** The shared tool list, with the sign-in tool described as it works here. */
export const workerTools: Tool[] = sharedTools.map((tool) =>
  tool.name === "teamsnap_auth"
    ? {
        ...tool,
        description:
          "Connect this server to your TeamSnap account. Returns a sign-in URL for the user to open in a browser (valid for ten minutes). Afterwards, confirm with teamsnap_auth_status.",
      }
    : tool
);

async function handleTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  config: Config,
  props: AuthProps,
  client: KvTeamSnapClient
): Promise<CallToolResult> {
  if (name === "teamsnap_auth") {
    const authUrl = await beginTeamSnapLink(env, config, props.githubId);
    return text({
      status: "pending",
      message: "Open this URL in your browser to connect TeamSnap. It works once and expires in ten minutes.",
      authUrl,
      next: "After signing in, call teamsnap_auth_status to confirm.",
    });
  }

  if (name === "teamsnap_auth_status") {
    const stored = await loadTokens(env, props.githubId);
    if (!stored) {
      return text({ authenticated: false, message: "Not connected to TeamSnap. Use teamsnap_auth to connect." });
    }
    try {
      const user = await client.getMe();
      return text({
        authenticated: true,
        user: { id: user.id, email: user.email, firstName: user.first_name, lastName: user.last_name },
      });
    } catch {
      return text({
        authenticated: true,
        user: { id: stored.teamsnapUserId, email: stored.teamsnapEmail },
        note: "Could not fetch fresh user info; the TeamSnap token may need re-authentication.",
      });
    }
  }

  if (name === "teamsnap_logout") {
    await clearTokens(env, props.githubId);
    return text({ status: "logged_out", message: "Disconnected from TeamSnap. Stored TeamSnap tokens were deleted." });
  }

  return handleDataToolCall(name, args);
}

/**
 * The protected /mcp route. OAuthProvider only calls this with a valid access
 * token for this resource, and puts the props stored at sign-in on ctx.props.
 */
export function createMcpHandler(config: Config): ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> } {
  return {
    async fetch(request, env, ctx): Promise<Response> {
      const props = (ctx as ExecutionContext<Partial<AuthProps>>).props;

      // Re-check the allowlist on every request, not only at sign-in: changing
      // ALLOWED_GITHUB_ID must cut off tokens that were issued before.
      if (!props || typeof props.githubId !== "string" || !isAllowedId(config, props.githubId)) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This account is not allowed to use this server." } },
          { status: 403 }
        );
      }
      const auth: AuthProps = { githubId: props.githubId, githubLogin: String(props.githubLogin ?? "") };

      const client = new KvTeamSnapClient(env, auth.githubId);
      await client.load();

      return requestClient.run(client, async () => {
        const server = new Server(
          { name: "teamsnap-mcp", version: "0.1.0" },
          { capabilities: { tools: {} }, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() }
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: workerTools }));
        server.setRequestHandler(CallToolRequestSchema, async (req) =>
          handleTool(req.params.name, (req.params.arguments as Record<string, unknown>) ?? {}, env, config, auth, client)
        );

        // Stateless: a fresh server and transport per request, plain JSON responses.
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await server.connect(transport);
        return transport.handleRequest(request);
      });
    },
  };
}
