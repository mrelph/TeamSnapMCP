import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { isAllowedLogin, type AuthProps, type Config, type Env } from "./env.js";
import { fetchGitHubUser, githubAuthorizeUrl, newPkceVerifier } from "./github.js";
import { consentPage, messagePage, pageHeaders } from "./pages.js";
import { finishTeamSnapLink } from "./teamsnap-link.js";

/** The one scope this server issues. It grants full use of the MCP tools. */
export const SCOPE = "teamsnap";

function redirect(location: string, headers?: Headers): Response {
  const out = new Headers(headers);
  out.set("Location", location);
  out.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers: out });
}

/** GET /authorize: validate the request, then show the consent page. */
async function showConsent(request: Request, env: Env, config: Config): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  return new Response(consentPage(details, consent.handle, config.allowedLogin), {
    headers: pageHeaders(consent.headers),
  });
}

/** POST /authorize: the user decided. Only after Allow do we involve GitHub. */
async function handleDecision(request: Request, env: Env, config: Config): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }

  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  const verifier = newPkceVerifier();
  const upstream = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });
  return redirect(await githubAuthorizeUrl(env, config, upstream.state, verifier), upstream.headers);
}

/**
 * GET /callback/github: GitHub sent the browser back. Recover the approved
 * request (bound to this browser by cookie), learn who signed in, and issue a
 * grant only if it is the allowed account.
 */
async function handleGitHubCallback(request: Request, env: Env, config: Config): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const resumed = await oauth.finishUpstream<{ verifier?: unknown }>(request);
  const original = resumed.request;
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const verifier = resumed.data?.verifier;

  if (params.get("error") || !code || typeof verifier !== "string") {
    return redirect(authorizationErrorRedirect(original, "access_denied"), resumed.headers);
  }

  const user = await fetchGitHubUser(env, config, code, verifier);
  if (!user) {
    return redirect(
      authorizationErrorRedirect(original, "server_error", "Could not verify the GitHub sign-in."),
      resumed.headers
    );
  }
  if (!isAllowedLogin(config, user.login)) {
    return redirect(
      authorizationErrorRedirect(original, "access_denied", "This GitHub account is not allowed to use this server."),
      resumed.headers
    );
  }

  const props: AuthProps = { githubId: user.id, githubLogin: user.login };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.id,
    metadata: { githubLogin: user.login },
    scope: [SCOPE],
    props,
  });
  return redirect(redirectTo, resumed.headers);
}

/** GET /callback/teamsnap: finish linking a TeamSnap account started by the teamsnap_auth tool. */
async function handleTeamSnapCallback(request: Request, env: Env, config: Config): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");

  if (params.get("error")) {
    return messagePage(400, "TeamSnap sign-in was not completed", "TeamSnap reported an error or you declined. Run teamsnap_auth again to retry.");
  }
  if (!code || !state) {
    return messagePage(400, "Missing parameters", "This page finishes a TeamSnap sign-in started by the teamsnap_auth tool. Run teamsnap_auth to get a fresh link.");
  }

  const result = await finishTeamSnapLink(env, config, code, state);
  if (!result.ok) {
    return result.reason === "unknown_state"
      ? messagePage(400, "Sign-in link expired", "This link is unknown, already used, or older than ten minutes. Run teamsnap_auth again.")
      : messagePage(502, "TeamSnap sign-in failed", "TeamSnap rejected the sign-in. Check the TeamSnap app's redirect URI and credentials, then run teamsnap_auth again.");
  }
  return messagePage(200, "TeamSnap connected", "You can close this window and return to Claude.");
}

/**
 * Everything that is not the protected /mcp route: the consent page, the two
 * OAuth callbacks, and a landing page. None of these routes reaches a tool.
 */
export function createDefaultHandler(config: Config): ExportedHandler<Env> {
  return {
    async fetch(request, env): Promise<Response> {
      const url = new URL(request.url);
      try {
        if (url.pathname === "/authorize") {
          if (request.method === "GET") return await showConsent(request, env, config);
          if (request.method === "POST") return await handleDecision(request, env, config);
          return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
        }
        if (request.method === "GET" && url.pathname === "/callback/github") {
          return await handleGitHubCallback(request, env, config);
        }
        if (request.method === "GET" && url.pathname === "/callback/teamsnap") {
          return await handleTeamSnapCallback(request, env, config);
        }
        if (request.method === "GET" && url.pathname === "/") {
          return messagePage(200, "TeamSnap MCP server", "This is a private MCP server. Add its /mcp URL to an MCP client to connect.");
        }
        return new Response("Not found", { status: 404 });
      } catch (error) {
        // A redirect back to the client is only safe once the library has
        // validated the client and its redirect URI; otherwise render here.
        if (error instanceof AuthorizationError && error.redirectTo) {
          return redirect(error.redirectTo);
        }
        if (error instanceof AuthorizationError) {
          return messagePage(400, "Authorization request not accepted", `${error.description} Start again from your MCP client.`);
        }
        if (error instanceof CimdFetchError) {
          return messagePage(400, "App could not be verified", "The app's metadata document could not be fetched or validated.");
        }
        throw error;
      }
    },
  };
}
