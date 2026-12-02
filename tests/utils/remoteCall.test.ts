import { describe, it, expect, vi } from "vitest";
import { createRemoteCaller, RemoteAuthError } from "../../src/utils/remoteCall.js";

function caller(fetchImpl: typeof fetch) {
  return createRemoteCaller({
    endpoint: "https://example.invalid/mcp",
    token: "t".repeat(32),
    fetchImpl,
    sleep: async () => {},
    log: () => {},
  });
}

const ok = (result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

describe("remote MCP caller", () => {
  it("sends the bearer token", async () => {
    const fetchImpl = vi.fn(async () => ok({ tools: [] }));
    await caller(fetchImpl as unknown as typeof fetch)("tools/list", undefined, { retry: true });
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${"t".repeat(32)}`);
  });

  it("never retries tools/call, even when the request fails", async () => {
    // The request may have reached TeamSnap before the failure: a retry could
    // send an announcement twice.
    const fetchImpl = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const call = caller(fetchImpl as unknown as typeof fetch);
    await expect(call("tools/call", { name: "teamsnap_send_announcement", arguments: {} })).rejects.toThrow("socket hang up");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not retry tools/call on a 5xx response either", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 502, statusText: "Bad Gateway" }));
    await expect(caller(fetchImpl as unknown as typeof fetch)("tools/call", { name: "x" })).rejects.toThrow("502");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries tools/list through a transient failure", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("cold start"))
      .mockResolvedValueOnce(new Response("", { status: 503, statusText: "Service Unavailable" }))
      .mockResolvedValueOnce(ok({ tools: [{ name: "a" }] }));
    const result = await caller(fetchImpl as unknown as typeof fetch)("tools/list", undefined, { retry: true });
    expect(result).toEqual({ tools: [{ name: "a" }] });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("gives up on tools/list after the retry limit", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(caller(fetchImpl as unknown as typeof fetch)("tools/list", undefined, { retry: true })).rejects.toThrow("down");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403])("fails at once with a clear error when the token is refused (%i)", async (status) => {
    const fetchImpl = vi.fn(async () => new Response("", { status }));
    const call = caller(fetchImpl as unknown as typeof fetch);
    const error = await call("tools/list", undefined, { retry: true }).catch((e) => e);
    expect(error).toBeInstanceOf(RemoteAuthError);
    expect(String(error.message)).toContain("TEAMSNAP_MCP_TOKEN");
    expect(String(error.message)).not.toContain("t".repeat(32));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
