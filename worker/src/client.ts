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

  private async refreshToken(): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number } | null> {
    if (!this.tokens?.refreshToken) return null;
    try {
      const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: this.tokens.refreshToken,
          client_id: this.env.TEAMSNAP_CLIENT_ID,
          client_secret: this.env.TEAMSNAP_CLIENT_SECRET,
        }),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
      const updated: StoredTeamSnapTokens = {
        ...this.tokens,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? this.tokens.refreshToken,
        expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
        updatedAt: Date.now(),
      };
      // The refresh took a network round trip. If the stored record changed
      // meanwhile (the user disconnected, or linked a different account), this
      // result is stale: writing it back would undo that. Drop it instead.
      const usedRefreshToken = this.tokens.refreshToken;
      const current = await loadTokens(this.env, this.githubId);
      if (!current || current.refreshToken !== usedRefreshToken) {
        this.tokens = current;
        return null;
      }
      await saveTokens(this.env, this.githubId, updated);
      this.tokens = updated;
      return { accessToken: updated.accessToken, refreshToken: data.refresh_token, expiresAt: updated.expiresAt };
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
