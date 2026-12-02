import { ENDPOINTS, API_BASE, TOKEN_URL } from "../../src/api/endpoints.js";
import { saveTokens } from "./client.js";
import type { Config, Env } from "./env.js";

const TEAMSNAP_AUTH_URL = "https://auth.teamsnap.com/oauth/authorize";
const TEAMSNAP_SCOPES = "read write";
const PENDING_TTL_SECONDS = 600;

export const teamsnapCallbackUrl = (config: Config) => `${config.origin}/callback/teamsnap`;

const pendingKey = (state: string) => `pending:${state}`;

/**
 * Start linking a TeamSnap account. Called from the authenticated
 * `teamsnap_auth` tool: the returned URL carries a single-use state, valid for
 * ten minutes, that ties the eventual callback to the signed-in GitHub user.
 */
export async function beginTeamSnapLink(env: Env, config: Config, githubId: string): Promise<string> {
  const stateBytes = crypto.getRandomValues(new Uint8Array(32));
  const state = Array.from(stateBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  await env.TEAMSNAP_KV.put(pendingKey(state), JSON.stringify({ githubId }), {
    expirationTtl: PENDING_TTL_SECONDS,
  });
  const params = new URLSearchParams({
    client_id: env.TEAMSNAP_CLIENT_ID,
    redirect_uri: teamsnapCallbackUrl(config),
    response_type: "code",
    scope: TEAMSNAP_SCOPES,
    state,
  });
  return `${TEAMSNAP_AUTH_URL}?${params.toString()}`;
}

export type LinkResult = { ok: true } | { ok: false; reason: "unknown_state" | "exchange_failed" };

/**
 * Finish linking at /callback/teamsnap. Only a state issued by
 * beginTeamSnapLink() within the last ten minutes is accepted, and only once.
 */
export async function finishTeamSnapLink(env: Env, config: Config, code: string, state: string): Promise<LinkResult> {
  if (!/^[0-9a-f]{64}$/.test(state)) return { ok: false, reason: "unknown_state" };
  const pending = await env.TEAMSNAP_KV.get<{ githubId?: unknown }>(pendingKey(state), "json");
  if (!pending || typeof pending.githubId !== "string") return { ok: false, reason: "unknown_state" };
  await env.TEAMSNAP_KV.delete(pendingKey(state));

  const tokenResponse = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: teamsnapCallbackUrl(config),
      client_id: env.TEAMSNAP_CLIENT_ID,
      client_secret: env.TEAMSNAP_CLIENT_SECRET,
    }),
  });
  if (!tokenResponse.ok) return { ok: false, reason: "exchange_failed" };
  const tokens = (await tokenResponse.json().catch(() => null)) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  } | null;
  if (!tokens || typeof tokens.access_token !== "string" || tokens.access_token === "") {
    return { ok: false, reason: "exchange_failed" };
  }

  // Best effort: remember which TeamSnap user this is, to save a /me call later.
  let teamsnapUserId: string | undefined;
  let teamsnapEmail: string | undefined;
  try {
    const me = await fetch(`${API_BASE}${ENDPOINTS.me}`, {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
    });
    if (me.ok) {
      const body = (await me.json()) as {
        collection?: { items?: Array<{ data?: Array<{ name: string; value: unknown }> }> };
      };
      const fields = body.collection?.items?.[0]?.data ?? [];
      const id = fields.find((f) => f.name === "id")?.value;
      const email = fields.find((f) => f.name === "email")?.value;
      if (id !== undefined && id !== null) teamsnapUserId = String(id);
      if (typeof email === "string") teamsnapEmail = email;
    }
  } catch {
    // optional
  }

  await saveTokens(env, pending.githubId, {
    accessToken: tokens.access_token,
    refreshToken: typeof tokens.refresh_token === "string" ? tokens.refresh_token : undefined,
    expiresAt: typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : undefined,
    teamsnapUserId,
    teamsnapEmail,
  });
  return { ok: true };
}
