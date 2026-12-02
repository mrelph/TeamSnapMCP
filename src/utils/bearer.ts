import { createHash, timingSafeEqual } from "node:crypto";

/** Minimum length accepted for a shared MCP endpoint token. */
export const MIN_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Check an `Authorization: Bearer <token>` header against the expected shared
 * token. Fails closed: a missing, short, or empty expected token never matches.
 * Compares SHA-256 digests in constant time so length and content don't leak.
 */
export function isAuthorizedBearer(
  authorizationHeader: string | undefined | null,
  expectedToken: string | undefined | null
): boolean {
  if (!expectedToken || expectedToken.length < MIN_TOKEN_LENGTH) return false;
  if (!authorizationHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return false;
  return timingSafeEqual(digest(match[1]), digest(expectedToken));
}
