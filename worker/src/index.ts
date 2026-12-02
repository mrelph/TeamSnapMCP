import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { SCOPE, createDefaultHandler } from "./default-handler.js";
import { ConfigError, readConfig, type Env } from "./env.js";
import { createMcpHandler } from "./mcp-handler.js";

/**
 * TeamSnap MCP server on Cloudflare Workers.
 *
 *   MCP client --OAuth--> this Worker --GitHub sign-in--> allowlisted account
 *                              |
 *                              +-- /mcp (Streamable HTTP) --> TeamSnap API
 *
 * OAuthProvider is both the authorization server (discovery, client
 * registration, token endpoint) and the gate in front of /mcp: a request
 * reaches the MCP handler only with an access token this Worker issued.
 */
function createProvider(env: Env): OAuthProvider<Env> {
  const config = readConfig(env);
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: createMcpHandler(config),
    defaultHandler: createDefaultHandler(config),
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    // Dynamic registration for clients that don't yet support metadata documents.
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource: config.resource,
      resource_name: "TeamSnap MCP",
    },
  });
}

let provider: OAuthProvider<Env> | undefined;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (!provider) {
      try {
        provider = createProvider(env);
      } catch (error) {
        if (error instanceof ConfigError) {
          // Names the missing settings, never their values.
          console.error(`teamsnap-mcp is misconfigured: ${error.message}`);
          return new Response(`Server is not configured: ${error.message}`, {
            status: 500,
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
          });
        }
        throw error;
      }
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
