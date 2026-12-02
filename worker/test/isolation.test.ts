import { createExecutionContext } from "cloudflare:test";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { teamsnapClient } from "../../src/api/registry.js";
import { KvTeamSnapClient, clearTokens, loadTokens, saveTokens } from "../src/client.js";
import { readConfig, type Env } from "../src/env.js";
import { createMcpHandler, requestClient } from "../src/mcp-handler.js";

const env = rawEnv as unknown as Env;
const config = readConfig(env);

afterEach(() => vi.restoreAllMocks());

describe("/mcp identity check", () => {
  const post = () =>
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  async function withProps(props: unknown): Promise<Response> {
    const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
    ctx.props = props;
    return createMcpHandler(config).fetch(post() as never, env, ctx as never);
  }

  it("serves a grant for the configured account id", async () => {
    expect((await withProps({ githubId: "4242", githubLogin: "anything" })).status).toBe(200);
  });

  it("refuses a grant issued to any other id, even with the hinted username", async () => {
    const response = await withProps({ githubId: "1", githubLogin: "allowed-user" });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("teamsnap_");
  });

  it("refuses a grant once the configured id changes", async () => {
    const moved = readConfig({ ...env, ALLOWED_GITHUB_ID: "9999" });
    const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
    ctx.props = { githubId: "4242", githubLogin: "allowed-user" };
    const response = await createMcpHandler(moved).fetch(post() as never, env, ctx as never);
    expect(response.status).toBe(403);
  });

  it("refuses a request with no grant props at all", async () => {
    expect((await withProps(undefined)).status).toBe(403);
    expect((await withProps({ githubLogin: "allowed-user" })).status).toBe(403);
  });
});

describe("per-request client isolation", () => {
  it("gives overlapping requests their own client, however they interleave", async () => {
    const a = new KvTeamSnapClient(env, "user-a");
    const b = new KvTeamSnapClient(env, "user-b");
    const seen: string[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const which = () => (teamsnapClient.getCore() === a.getCore() ? "a" : teamsnapClient.getCore() === b.getCore() ? "b" : "?");

    await Promise.all([
      requestClient.run(a, async () => {
        seen.push(`a1:${which()}`);
        await tick();
        await tick();
        seen.push(`a2:${which()}`);
      }),
      requestClient.run(b, async () => {
        await tick();
        seen.push(`b1:${which()}`);
        await tick();
        await tick();
        seen.push(`b2:${which()}`);
      }),
    ]);

    expect(seen.sort()).toEqual(["a1:a", "a2:a", "b1:b", "b2:b"]);
  });

  it("falls back to 'not signed in' outside a request, never to a previous request's client", async () => {
    const a = new KvTeamSnapClient(env, "user-a");
    await requestClient.run(a, async () => {
      expect(teamsnapClient.getCore()).toBe(a.getCore());
    });
    expect(teamsnapClient.isAuthenticated()).toBe(false);
    expect(teamsnapClient.getCore()).not.toBe(a.getCore());
  });
});

describe("token refresh does not resurrect or overwrite credentials", () => {
  const stale = { accessToken: "expired", refreshToken: "refresh-1" };

  /** TeamSnap answers 401 once, then the token endpoint runs `during` before replying. */
  function mockRefresh(during: () => Promise<void>) {
    let apiCalls = 0;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://auth.teamsnap.com/oauth/token") {
        await during();
        return Response.json({ access_token: "refreshed", refresh_token: "refresh-2", expires_in: 7200 });
      }
      apiCalls++;
      return apiCalls === 1
        ? new Response("unauthorized", { status: 401 })
        : Response.json({ collection: { items: [] } });
    });
  }

  it("saves the refreshed tokens in the ordinary case", async () => {
    await saveTokens(env, "r1", stale);
    const client = new KvTeamSnapClient(env, "r1");
    await client.load();
    mockRefresh(async () => {});
    await client.getCore().searchMany("/teams/search?user_id=1");
    expect(await loadTokens(env, "r1")).toMatchObject({ accessToken: "refreshed", refreshToken: "refresh-2" });
    await clearTokens(env, "r1");
  });

  it("does not write tokens back after a logout that happened during the refresh", async () => {
    await saveTokens(env, "r2", stale);
    const client = new KvTeamSnapClient(env, "r2");
    await client.load();
    mockRefresh(() => clearTokens(env, "r2"));
    await expect(client.getCore().searchMany("/teams/search?user_id=1")).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r2")).toBeNull();
    expect(client.isAuthenticated()).toBe(false);
  });

  it("does not overwrite an account that was linked during the refresh", async () => {
    await saveTokens(env, "r3", stale);
    const client = new KvTeamSnapClient(env, "r3");
    await client.load();
    mockRefresh(() => saveTokens(env, "r3", { accessToken: "other-account", refreshToken: "other-refresh" }));
    await expect(client.getCore().searchMany("/teams/search?user_id=1")).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r3")).toMatchObject({ accessToken: "other-account", refreshToken: "other-refresh" });
    await clearTokens(env, "r3");
  });
});
