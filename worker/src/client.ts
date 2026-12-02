import { TeamSnapCore, type CoreCredentials } from "../../src/api/core.js";
import { ENDPOINTS, TOKEN_URL } from "../../src/api/endpoints.js";
import type { TeamSnapClientLike } from "../../src/api/registry.js";
import type { ParsedItem } from "../../src/api/types.js";
import { decryptJson, encryptJson } from "./crypto.js";
import type { Env } from "./env.js";

/**
 * TeamSnap tokens, stored in KV encrypted with TOKEN_ENCRYPTION_KEY (see crypto.ts).
 * The OAuth client secret is NOT stored here; it stays a Worker secret.
 */
export interface StoredTeamSnapTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  teamsnapUserId?: string;
  teamsnapEmail?: string;
  updatedAt: number;
}

const credsKey = (githubId: string) => `creds:${githubId}`;

/**
 * Read and decrypt the stored tokens. A record that does not decrypt (the
 * encryption key changed, or the value was altered) reads as "not connected",
 * and the user re-links with teamsnap_auth.
 */
export async function loadTokens(env: Env, githubId: string): Promise<StoredTeamSnapTokens | null> {
  const key = credsKey(githubId);
  const stored = await env.TEAMSNAP_KV.get(key);
  if (!stored) return null;
  const tokens = await decryptJson<StoredTeamSnapTokens>(env.TOKEN_ENCRYPTION_KEY, key, stored);
  if (!tokens) {
    console.warn("Stored TeamSnap tokens could not be decrypted; treating as not connected.");
    return null;
  }
  return tokens;
}

export async function saveTokens(
  env: Env,
  githubId: string,
  tokens: Omit<StoredTeamSnapTokens, "updatedAt">
): Promise<void> {
  const key = credsKey(githubId);
  await env.TEAMSNAP_KV.put(key, await encryptJson(env.TOKEN_ENCRYPTION_KEY, key, { ...tokens, updatedAt: Date.now() }));
}

export async function clearTokens(env: Env, githubId: string): Promise<void> {
  await env.TEAMSNAP_KV.delete(credsKey(githubId));
}

/**
 * TeamSnap client backed by Workers KV, scoped to one signed-in GitHub user.
 * Construct one per request and `await load()` before use.
 */
export class KvTeamSnapClient implements TeamSnapClientLike {
  private tokens: StoredTeamSnapTokens | null = null;
  private readonly core: TeamSnapCore;

  constructor(
    private readonly env: Env,
    private readonly githubId: string
  ) {
    this.core = new TeamSnapCore({
      getCredentials: () => this.toCoreCredentials(),
      onRefresh: () => this.refreshToken(),
    });
  }

  async load(): Promise<void> {
    this.tokens = await loadTokens(this.env, this.githubId);
  }

  private toCoreCredentials(): CoreCredentials | null {
    if (!this.tokens) return null;
    return {
      accessToken: this.tokens.accessToken,
      refreshToken: this.tokens.refreshToken,
      expiresAt: this.tokens.expiresAt,
      clientId: this.env.TEAMSNAP_CLIENT_ID,
      clientSecret: this.env.TEAMSNAP_CLIENT_SECRET,
    };
  }

  isAuthenticated(): boolean {
    return this.tokens !== null && !!this.tokens.accessToken;
  }

  /** Tokens are loaded per request; nothing to re-read mid-request. */
  reloadCredentials(): void {}

  /**
   * Re-read the stored record after a refresh attempt that we cannot use, and
   * decide whether the request can carry on.
   *
   * - Unchanged record: nothing happened elsewhere; the caller decides.
   * - Same TeamSnap account, different tokens: another request refreshed
   *   first. Its tokens are good, so use them. Failing here would tell the
   *   user to re-link an account that is linked and working.
   * - Gone, or a different account: the user disconnected or re-linked while
   *   this request was in flight. Do not write, and do not carry on with
   *   tokens the request did not start with.
   */
  private async reconcile(usedRefreshToken: string): Promise<"unchanged" | "adopted" | "superseded"> {
    const mine = this.tokens;
    const current = await loadTokens(this.env, this.githubId);
    if (current && current.refreshToken === usedRefreshToken) return "unchanged";
    const sameAccount =
      !!current && !!mine?.teamsnapUserId && current.teamsnapUserId === mine.teamsnapUserId && !!current.accessToken;
    this.tokens = current;
    return sameAccount ? "adopted" : "superseded";
  }

  private async refreshToken(): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number } | null> {
    const usedRefreshToken = this.tokens?.refreshToken;
    if (!this.tokens || !usedRefreshToken) return null;
    const adopted = () => {
      const t = this.tokens!;
      return { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    };
    try {
      const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: usedRefreshToken,
          client_id: this.env.TEAMSNAP_CLIENT_ID,
          client_secret: this.env.TEAMSNAP_CLIENT_SECRET,
        }),
      });
      const data = response.ok
        ? ((await response.json().catch(() => null)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null)
        : null;
      // No usable token came back: TeamSnap refused the refresh token (another
      // request may have used it first), or answered without an access token.
      // Never store such a response.
      if (!data || typeof data.access_token !== "string" || data.access_token === "") {
        return (await this.reconcile(usedRefreshToken)) === "adopted" ? adopted() : null;
      }

      const updated: StoredTeamSnapTokens = {
        ...this.tokens,
        accessToken: data.access_token,
        refreshToken: typeof data.refresh_token === "string" && data.refresh_token !== "" ? data.refresh_token : usedRefreshToken,
        expiresAt: typeof data.expires_in === "number" ? Date.now() + data.expires_in * 1000 : undefined,
        updatedAt: Date.now(),
      };
      // The refresh took a network round trip, and the stored record may have
      // changed meanwhile. Only write if it has not. This is best effort: KV
      // reads can lag a recent write and there is no compare-and-set.
      const outcome = await this.reconcile(usedRefreshToken);
      if (outcome === "adopted") return adopted();
      if (outcome === "superseded") return null;
      await saveTokens(this.env, this.githubId, updated);
      this.tokens = updated;
      return { accessToken: updated.accessToken, refreshToken: updated.refreshToken, expiresAt: updated.expiresAt };
    } catch {
      return null;
    }
  }

  getCore(): TeamSnapCore {
    return this.core;
  }

  async getMe(): Promise<ParsedItem> {
    const result = await this.core.searchOne(ENDPOINTS.me);
    if (!result) throw new Error("No user data returned");
    return result;
  }

  async getTeams(): Promise<ParsedItem[]> {
    let userId = this.tokens?.teamsnapUserId;
    if (!userId) {
      const me = await this.getMe();
      userId = String(me.id);
    }
    return this.core.searchMany(`${ENDPOINTS.teams}?user_id=${encodeURIComponent(userId)}`);
  }

  async getTeam(teamId: string): Promise<ParsedItem> {
    const team = await this.core.searchOne(`${ENDPOINTS.teams}?id=${teamId}`);
    if (!team) throw new Error(`Team ${teamId} not found`);
    return team;
  }

  getTeamMembers(teamId: string): Promise<ParsedItem[]> {
    return this.core.searchMany(`${ENDPOINTS.members}?team_id=${teamId}`);
  }

  getTeamEvents(teamId: string): Promise<ParsedItem[]> {
    return this.core.searchMany(`${ENDPOINTS.events}?team_id=${teamId}`);
  }

  async getEvent(eventId: string): Promise<ParsedItem> {
    const event = await this.core.searchOne(`${ENDPOINTS.events}?id=${eventId}`);
    if (!event) throw new Error(`Event ${eventId} not found`);
    return event;
  }

  getAvailabilities(eventId: string): Promise<ParsedItem[]> {
    return this.core.searchMany(`${ENDPOINTS.availabilities}?event_id=${eventId}`);
  }

  getMemberAvailabilities(memberId: string): Promise<ParsedItem[]> {
    return this.core.searchMany(`${ENDPOINTS.availabilities}?member_id=${memberId}`);
  }
}
