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

describe("per-request client isolation through the /mcp handler", () => {
  it("sends each overlapping request to TeamSnap with its own tokens", async () => {
    // Two accounts need two configurations, since one accepts a single id.
    // Both handlers share the module-level registry, which is what is under test.
    const configA = readConfig({ ...env, ALLOWED_GITHUB_ID: "1001" });
    const configB = readConfig({ ...env, ALLOWED_GITHUB_ID: "1002" });
    await saveTokens(env, "1001", { accessToken: "token-a" });
    await saveTokens(env, "1002", { accessToken: "token-b" });

    // Request B reaches TeamSnap first; request A cannot even be parsed until
    // then, because its body is held back. A handler that registered one
    // shared client would by now have replaced A's client with B's.
    let bReachedTeamSnap!: () => void;
    const bHasReachedTeamSnap = new Promise<void>((resolve) => (bReachedTeamSnap = resolve));
    const seen: Array<{ team: string; bearer: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const bearer = new Headers(init?.headers).get("Authorization");
      const team = /[?&](?:team_)?id=(\d+)/.exec(url)?.[1] ?? url;
      seen.push({ team, bearer });
      if (team === "222") bReachedTeamSnap();
      return Response.json({ collection: { items: [{ href: url, data: [{ name: "id", value: Number(team) }] }] } });
    });

    const call = (teamId: string) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "teamsnap_get_team", arguments: { team_id: teamId } } });
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const heldBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bHasReachedTeamSnap;
        controller.enqueue(new TextEncoder().encode(call("111")));
        controller.close();
      },
    });
    const ctxFor = (githubId: string) => {
      const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
      ctx.props = { githubId, githubLogin: "x" };
      return ctx;
    };

    const requestA = new Request("https://mcp.example.test/mcp", { method: "POST", headers, body: heldBody, duplex: "half" } as RequestInit);
    const requestB = new Request("https://mcp.example.test/mcp", { method: "POST", headers, body: call("222") });
    const [responseA, responseB] = await Promise.all([
      createMcpHandler(configA).fetch(requestA as never, env, ctxFor("1001") as never),
      createMcpHandler(configB).fetch(requestB as never, env, ctxFor("1002") as never),
    ]);

    expect(responseA.status).toBe(200);
    expect(responseB.status).toBe(200);
    expect(seen).toContainEqual({ team: "111", bearer: "Bearer token-a" });
    expect(seen).toContainEqual({ team: "222", bearer: "Bearer token-b" });
    // Every outbound call, not only the first, carried its own request's token.
    for (const call of seen) {
      expect(call).toEqual({ team: call.team, bearer: call.team === "111" ? "Bearer token-a" : "Bearer token-b" });
    }
    await clearTokens(env, "1001");
    await clearTokens(env, "1002");
  });
});

describe("/mcp accepts POST only", () => {
  it.each(["GET", "DELETE"])("answers %s with 405 instead of opening a stream", async (method) => {
    const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
    ctx.props = { githubId: "4242", githubLogin: "allowed-user" };
    const request = new Request("https://mcp.example.test/mcp", { method, headers: { Accept: "text/event-stream" } });
    const response = await createMcpHandler(config).fetch(request as never, env, ctx as never);
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect(response.headers.get("Content-Type")).not.toContain("text/event-stream");
  });
});

describe("token refresh does not resurrect or overwrite credentials", () => {
  const stale = { accessToken: "expired", refreshToken: "refresh-1", teamsnapUserId: "ts-user-1" };
  const fresh = () => Response.json({ access_token: "refreshed", refresh_token: "refresh-2", expires_in: 7200 });

  /**
   * TeamSnap answers 401 to the expired token and 200 to any other. The token
   * endpoint runs `during` before replying with `reply()`. Returns the bearer
   * tokens the API was called with, in order.
   */
  function mockRefresh(during: () => Promise<void>, reply: () => Response = fresh): string[] {
    const bearers: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://auth.teamsnap.com/oauth/token") {
        await during();
        return reply();
      }
      const bearer = new Headers(init?.headers).get("Authorization") ?? "";
      bearers.push(bearer);
      return bearer === "Bearer expired"
        ? new Response("unauthorized", { status: 401 })
        : Response.json({ collection: { items: [] } });
    });
    return bearers;
  }

  async function clientFor(id: string) {
    await saveTokens(env, id, stale);
    const client = new KvTeamSnapClient(env, id);
    await client.load();
    return client;
  }
  const search = (client: KvTeamSnapClient) => client.getCore().searchMany("/teams/search?user_id=1");
  /** What a second request, refreshing first for the same account, would have stored. */
  const otherRequestRefreshed = (id: string) => () =>
    saveTokens(env, id, { accessToken: "from-other-request", refreshToken: "refresh-other", teamsnapUserId: "ts-user-1" });

  it("saves the refreshed tokens in the ordinary case", async () => {
    const client = await clientFor("r1");
    const bearers = mockRefresh(async () => {});
    await search(client);
    expect(bearers).toEqual(["Bearer expired", "Bearer refreshed"]);
    expect(await loadTokens(env, "r1")).toMatchObject({ accessToken: "refreshed", refreshToken: "refresh-2", teamsnapUserId: "ts-user-1" });
    await clearTokens(env, "r1");
  });

  it("does not write tokens back after a logout that happened during the refresh", async () => {
    const client = await clientFor("r2");
    mockRefresh(() => clearTokens(env, "r2"));
    await expect(search(client)).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r2")).toBeNull();
    expect(client.isAuthenticated()).toBe(false);
  });

  it("does not overwrite, or carry on as, a different account linked during the refresh", async () => {
    const client = await clientFor("r3");
    const bearers = mockRefresh(() =>
      saveTokens(env, "r3", { accessToken: "other-account", refreshToken: "other-refresh", teamsnapUserId: "ts-user-2" })
    );
    await expect(search(client)).rejects.toThrow(/reauthentication_required/);
    expect(bearers).toEqual(["Bearer expired"]);
    expect(await loadTokens(env, "r3")).toMatchObject({ accessToken: "other-account", refreshToken: "other-refresh" });
    await clearTokens(env, "r3");
  });

  it("treats a changed record as a different account when the account is unknown", async () => {
    await saveTokens(env, "r4", { accessToken: "expired", refreshToken: "refresh-1" });
    const client = new KvTeamSnapClient(env, "r4");
    await client.load();
    mockRefresh(() => saveTokens(env, "r4", { accessToken: "unknown-account", refreshToken: "other-refresh" }));
    await expect(search(client)).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r4")).toMatchObject({ accessToken: "unknown-account" });
    await clearTokens(env, "r4");
  });

  it("carries on with the tokens another request refreshed first, without overwriting them", async () => {
    const client = await clientFor("r5");
    const bearers = mockRefresh(otherRequestRefreshed("r5"));
    await search(client);
    expect(bearers).toEqual(["Bearer expired", "Bearer from-other-request"]);
    expect(await loadTokens(env, "r5")).toMatchObject({ accessToken: "from-other-request", refreshToken: "refresh-other" });
    await clearTokens(env, "r5");
  });

  it("carries on when TeamSnap refuses a refresh token another request already used", async () => {
    const client = await clientFor("r6");
    const bearers = mockRefresh(otherRequestRefreshed("r6"), () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await search(client);
    expect(bearers).toEqual(["Bearer expired", "Bearer from-other-request"]);
    expect(await loadTokens(env, "r6")).toMatchObject({ accessToken: "from-other-request", refreshToken: "refresh-other" });
    await clearTokens(env, "r6");
  });

  it("asks for a new sign-in when the refresh is refused and nothing else refreshed", async () => {
    const client = await clientFor("r7");
    mockRefresh(async () => {}, () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(search(client)).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r7")).toMatchObject({ accessToken: "expired", refreshToken: "refresh-1" });
    await clearTokens(env, "r7");
  });

  it("does not store a successful response that has no access token", async () => {
    const client = await clientFor("r8");
    mockRefresh(async () => {}, () => Response.json({ error: "temporarily_unavailable" }));
    await expect(search(client)).rejects.toThrow(/reauthentication_required/);
    expect(await loadTokens(env, "r8")).toMatchObject({ accessToken: "expired", refreshToken: "refresh-1" });
    await clearTokens(env, "r8");
  });
});
