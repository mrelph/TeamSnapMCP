/**
 * Application-level encryption for values stored in Workers KV.
 *
 * AES-256-GCM with a key held as a Worker secret (TOKEN_ENCRYPTION_KEY). The
 * KV key name is bound in as additional authenticated data, so a ciphertext
 * copied to a different KV key will not decrypt. Reading KV alone (dashboard,
 * API token, export) therefore yields nothing usable.
 */

const VERSION = 1;
const IV_BYTES = 12;
export const KEY_BYTES = 32;

export interface EncryptedRecord {
  v: typeof VERSION;
  /** base64 96-bit nonce, fresh per write */
  iv: string;
  /** base64 ciphertext with the GCM tag appended */
  ct: string;
}

function fromBase64(value: string): Uint8Array | null {
  try {
    const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized);
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of array) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decode TOKEN_ENCRYPTION_KEY (base64 or base64url). Null unless it is exactly 32 bytes. */
export function decodeKeyMaterial(secret: unknown): Uint8Array | null {
  if (typeof secret !== "string" || secret.trim() === "") return null;
  const bytes = fromBase64(secret);
  return bytes && bytes.length === KEY_BYTES ? bytes : null;
}

// Importing a key is cheap but not free; keep the last one per isolate.
let cached: { secret: string; key: Promise<CryptoKey> } | undefined;

function importKey(secret: string): Promise<CryptoKey> {
  if (cached?.secret === secret) return cached.key;
  const material = decodeKeyMaterial(secret);
  if (!material) {
    // readConfig() rejects this before any request is served; this is a backstop.
    return Promise.reject(new Error("TOKEN_ENCRYPTION_KEY is not a base64-encoded 32-byte key"));
  }
  const key = crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  cached = { secret, key };
  return key;
}

export async function encryptJson(secret: string, kvKey: string, value: unknown): Promise<string> {
  const key = await importKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(kvKey) },
    key,
    new TextEncoder().encode(JSON.stringify(value))
  );
  const record: EncryptedRecord = { v: VERSION, iv: toBase64(iv), ct: toBase64(ciphertext) };
  return JSON.stringify(record);
}

/**
 * Decrypt a stored record. Returns null for anything that cannot be
 * authenticated: a different key, a tampered or relocated value, an
 * unencrypted record, or malformed JSON. Callers treat null as "nothing
 * stored", never as an error to work around.
 */
export async function decryptJson<T>(secret: string, kvKey: string, stored: string | null): Promise<T | null> {
  if (!stored) return null;
  let record: Partial<EncryptedRecord>;
  try {
    record = JSON.parse(stored) as Partial<EncryptedRecord>;
  } catch {
    return null;
  }
  if (record?.v !== VERSION || typeof record.iv !== "string" || typeof record.ct !== "string") return null;
  const iv = fromBase64(record.iv);
  const ciphertext = fromBase64(record.ct);
  if (!iv || iv.length !== IV_BYTES || !ciphertext) return null;
  try {
    const key = await importKey(secret);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(kvKey) },
      key,
      ciphertext
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } catch {
    return null;
  }
}
