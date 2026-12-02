import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { decodeKeyMaterial } from "./crypto.js";

export interface Env {
  OAUTH_KV: KVNamespace;
  TEAMSNAP_KV: KVNamespace;
  /** Injected by OAuthProvider for the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;

  PUBLIC_URL: string;
  /** Numeric id of the one GitHub account allowed to sign in. */
  ALLOWED_GITHUB_ID: string;
  /** Optional. Username shown on the consent page; display only, never used to authorize. */
  GITHUB_LOGIN_HINT?: string;
  TEAMSNAP_TIMEZONE?: string;

  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  TEAMSNAP_CLIENT_ID: string;
  TEAMSNAP_CLIENT_SECRET: string;
  /** Base64-encoded 32-byte key that encrypts TeamSnap tokens at rest in KV. */
  TOKEN_ENCRYPTION_KEY: string;
}

/** What completeAuthorization() stores and the /mcp handler receives as ctx.props. */
export interface AuthProps {
  githubId: string;
  githubLogin: string;
}

export interface Config {
  /** Origin of this Worker, e.g. https://teamsnap-mcp.example.workers.dev */
  origin: string;
  /** Canonical MCP resource: `${origin}/mcp`. Every access token is bound to it. */
  resource: string;
  /** Numeric GitHub account id, as a string. The only thing authorization is based on. */
  allowedId: string;
  /** Display-only username for the consent page, if configured. */
  loginHint: string | null;
}

export class ConfigError extends Error {}

const REQUIRED: Array<keyof Env> = [
  "PUBLIC_URL",
  "ALLOWED_GITHUB_ID",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "TEAMSNAP_CLIENT_ID",
  "TEAMSNAP_CLIENT_SECRET",
  "TOKEN_ENCRYPTION_KEY",
];

/**
 * Validate configuration. Fails closed: with anything missing the Worker
 * serves an error instead of running with, say, an empty allowlist.
 * Error messages name the missing settings, never their values.
 */
export function readConfig(env: Env): Config {
  const missing = REQUIRED.filter((name) => {
    const value = env[name];
    return typeof value !== "string" || value.trim() === "";
  });
  if (missing.length > 0) {
    throw new ConfigError(`Missing configuration: ${missing.join(", ")}`);
  }

  let url: URL;
  try {
    url = new URL(env.PUBLIC_URL);
  } catch {
    throw new ConfigError("PUBLIC_URL is not a valid URL");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new ConfigError("PUBLIC_URL must be https:// (http:// is accepted only for localhost)");
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "") {
    throw new ConfigError("PUBLIC_URL must be a bare origin, e.g. https://teamsnap-mcp.example.workers.dev");
  }

  // Authorization is by GitHub's numeric account id, which never changes and is
  // never reassigned. A username can be renamed, and a released name can be
  // registered by someone else, so it is not an identity.
  const allowedId = env.ALLOWED_GITHUB_ID.trim();
  if (!/^[1-9][0-9]{0,18}$/.test(allowedId)) {
    throw new ConfigError("ALLOWED_GITHUB_ID must be a numeric GitHub account id (see: https://api.github.com/users/<username>)");
  }
  const hint = typeof env.GITHUB_LOGIN_HINT === "string" ? env.GITHUB_LOGIN_HINT.trim() : "";

  if (!decodeKeyMaterial(env.TOKEN_ENCRYPTION_KEY)) {
    throw new ConfigError("TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key (generate one with: openssl rand -base64 32)");
  }

  return { origin: url.origin, resource: `${url.origin}/mcp`, allowedId, loginHint: hint === "" ? null : hint };
}

/** True only for the configured account id. Accepts the id as GitHub returns it (number) or as stored (string). */
export function isAllowedId(config: Config, id: unknown): boolean {
  if (typeof id !== "string" && typeof id !== "number") return false;
  return String(id) === config.allowedId;
}
