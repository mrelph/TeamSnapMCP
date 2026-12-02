import type { Config, Env } from "./env.js";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";

export const githubCallbackUrl = (config: Config) => `${config.origin}/callback/github`;

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of array) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh PKCE verifier (RFC 7636): 32 random bytes, base64url. */
export function newPkceVerifier(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

/**
 * Where to send the browser to sign in with GitHub. No scopes are requested:
 * we only need to learn who the user is, which the default grant allows.
 */
export async function githubAuthorizeUrl(env: Env, config: Config, state: string, verifier: string): Promise<string> {
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: githubCallbackUrl(config),
    state,
    allow_signup: "false",
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  });
  return `${GITHUB_AUTHORIZE_URL}?${params.toString()}`;
}

export interface GitHubUser {
  id: string;
  login: string;
}

/**
 * Exchange the authorization code and ask GitHub who signed in. The GitHub
 * token is used for that one call and then dropped; it is never stored.
 * Returns null on any failure, without surfacing GitHub's response bodies.
 */
export async function fetchGitHubUser(
  env: Env,
  config: Config,
  code: string,
  verifier: string
): Promise<GitHubUser | null> {
  const tokenResponse = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: githubCallbackUrl(config),
      code_verifier: verifier,
    }),
  });
  if (!tokenResponse.ok) return null;
  const token = (await tokenResponse.json().catch(() => null)) as { access_token?: unknown } | null;
  if (!token || typeof token.access_token !== "string" || token.access_token === "") return null;

  const userResponse = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "teamsnap-mcp-worker",
    },
  });
  if (!userResponse.ok) return null;
  const user = (await userResponse.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
  if (!user || typeof user.login !== "string" || (typeof user.id !== "number" && typeof user.id !== "string")) {
    return null;
  }
  return { id: String(user.id), login: user.login };
}
