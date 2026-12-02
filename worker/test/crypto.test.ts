import { env as rawEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { clearTokens, loadTokens, saveTokens } from "../src/client.js";
import { decodeKeyMaterial, decryptJson, encryptJson } from "../src/crypto.js";
import type { Env } from "../src/env.js";

const env = rawEnv as unknown as Env;
const KEY_A = btoa("a".repeat(32));
const KEY_B = btoa("b".repeat(32));
const tokens = { accessToken: "ts_access_value", refreshToken: "ts_refresh_value", teamsnapEmail: "coach@example.com" };

describe("KV encryption", () => {
  it("round-trips a value under the same key and KV key name", async () => {
    const stored = await encryptJson(KEY_A, "creds:1", tokens);
    expect(await decryptJson(KEY_A, "creds:1", stored)).toEqual(tokens);
  });

  it("stores nothing readable", async () => {
    const stored = await encryptJson(KEY_A, "creds:1", tokens);
    for (const value of Object.values(tokens)) expect(stored).not.toContain(value);
  });

  it("uses a fresh nonce on every write", async () => {
    const one = JSON.parse(await encryptJson(KEY_A, "creds:1", tokens));
    const two = JSON.parse(await encryptJson(KEY_A, "creds:1", tokens));
    expect(one.iv).not.toBe(two.iv);
    expect(one.ct).not.toBe(two.ct);
  });

  it("does not decrypt under a different key", async () => {
    const stored = await encryptJson(KEY_A, "creds:1", tokens);
    expect(await decryptJson(KEY_B, "creds:1", stored)).toBeNull();
  });

  it("does not decrypt a ciphertext moved to another KV key", async () => {
    const stored = await encryptJson(KEY_A, "creds:1", tokens);
    expect(await decryptJson(KEY_A, "creds:2", stored)).toBeNull();
  });

  it("does not decrypt a tampered ciphertext", async () => {
    const record = JSON.parse(await encryptJson(KEY_A, "creds:1", tokens));
    const bytes = Uint8Array.from(atob(record.ct), (c) => c.charCodeAt(0));
    bytes[0] ^= 1;
    record.ct = btoa(String.fromCharCode(...bytes));
    expect(await decryptJson(KEY_A, "creds:1", JSON.stringify(record))).toBeNull();
  });

  it("rejects unencrypted or malformed records instead of trusting them", async () => {
    expect(await decryptJson(KEY_A, "creds:1", JSON.stringify({ accessToken: "planted" }))).toBeNull();
    expect(await decryptJson(KEY_A, "creds:1", "not json")).toBeNull();
    expect(await decryptJson(KEY_A, "creds:1", null)).toBeNull();
  });

  it("accepts only 32-byte base64 or base64url key material", () => {
    expect(decodeKeyMaterial(KEY_A)?.length).toBe(32);
    expect(decodeKeyMaterial(KEY_A.replace(/\+/g, "-").replace(/\//g, "_"))?.length).toBe(32);
    expect(decodeKeyMaterial(btoa("short"))).toBeNull();
    expect(decodeKeyMaterial("")).toBeNull();
    expect(decodeKeyMaterial(undefined)).toBeNull();
  });
});

describe("token storage", () => {
  it("saves ciphertext and loads it back", async () => {
    await saveTokens(env, "777", tokens);
    const raw = (await env.TEAMSNAP_KV.get("creds:777"))!;
    expect(raw).not.toContain("ts_access_value");
    expect(await loadTokens(env, "777")).toMatchObject(tokens);
    await clearTokens(env, "777");
    expect(await loadTokens(env, "777")).toBeNull();
  });

  it("reads as not connected after the encryption key changes", async () => {
    await saveTokens(env, "778", tokens);
    expect(await loadTokens({ ...env, TOKEN_ENCRYPTION_KEY: KEY_B }, "778")).toBeNull();
    await clearTokens(env, "778");
  });

  it("ignores a plaintext record planted in KV", async () => {
    await env.TEAMSNAP_KV.put("creds:779", JSON.stringify({ accessToken: "planted", updatedAt: 1 }));
    expect(await loadTokens(env, "779")).toBeNull();
    await env.TEAMSNAP_KV.delete("creds:779");
  });
});
