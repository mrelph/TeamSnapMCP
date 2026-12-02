import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { ConfigError, readConfig, type Env } from "../src/env.js";

const env = rawEnv as unknown as Env;
const ORIGIN = "https://mcp.example.test";
const CLIENT_REDIRECT = "https://client.example/callback";

async function call(input: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request(`${ORIGIN}${input}`, { redirect: "manual", ...init });
  const response = await worker.fetch(request as unknown as Parameters<typeof worker.fetch>[0], env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** A tiny cookie jar: the consent and upstream steps are bound to the browser by cookie. */
class Browser {
  private cookies = new Map<string, string>();
  absorb(response: Response): void {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1);
      if (/max-age=0/i.test(cookie) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): Record<string, string> {
    if (this.cookies.size === 0) return {};
    return { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") };
  }
}

function b64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function registerClient(name = "Test Client"): Promise<string> {
  const response = await call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [CLIENT_REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function authorizeUrl(clientId: string, verifier: string): Promise<string> {
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    scope: "teamsnap",
    state: "client-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  return `/authorize?${params.toString()}`;
}

function handleFrom(html: string): string {
  const match = /name="handle" value="([^"]+)"/.exec(html);
  if (!match) throw new Error("no consent handle in page");
  return match[1];
}

type Route = (url: URL, init: RequestInit | undefined, request: Request | undefined) => Response | undefined;

/** Replace outbound fetch. Anything not explicitly routed fails the test. */
function mockOutbound(...routes: Route[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : String(input));
    for (const route of routes) {
      const response = route(url, init, request);
      if (response) return response;
    }
    throw new Error(`unexpected outbound request: ${url.origin}${url.pathname}`);
  });
}

const github =
  (login: string, id = 4242): Route =>
  (url) => {
    if (url.href === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gho_test" });
    if (url.href === "https://api.github.com/user") return Response.json({ id, login });
    return undefined;
  };

function collection(items: Array<Record<string, unknown>>) {
  return Response.json({
    collection: {
      version: "1.0",
      href: "",
      items: items.map((item) => ({
        href: "",
        links: [],
        data: Object.entries(item).map(([name, value]) => ({ name, value })),
      })),
    },
  });
}

const teamsnap: Route = (url, init) => {
  if (url.href === "https://auth.teamsnap.com/oauth/token") {
    return Response.json({ access_token: "ts_access", refresh_token: "ts_refresh", expires_in: 7200 });
  }
  if (url.origin === "https://api.teamsnap.com") {
    const auth = new Headers(init?.headers).get("Authorization");
    if (auth !== "Bearer ts_access") return new Response("unauthorized", { status: 401 });
    if (url.pathname === "/v3/me") return collection([{ id: 99, email: "coach@example.com", first_name: "Sam", last_name: "Coach" }]);
    if (url.pathname === "/v3/teams/search") return collection([{ id: 7, name: "Hawks", sport_id: 2, season_name: "Fall" }]);
  }
  return undefined;
};

/** Drive the browser part of sign-in up to the redirect back to the MCP client. */
async function signIn(browser: Browser, clientId: string, verifier: string): Promise<URL> {
  const consent = await call(await authorizeUrl(clientId, verifier), { headers: browser.header() });
  expect(consent.status).toBe(200);
  browser.absorb(consent);
  const handle = handleFrom(await consent.text());

  const decision = await call("/authorize", {
    method: "POST",
    headers: { ...browser.header(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(decision.status).toBe(302);
  browser.absorb(decision);
  const toGitHub = new URL(decision.headers.get("Location")!);
  expect(toGitHub.origin + toGitHub.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(toGitHub.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback/github`);
  expect(toGitHub.searchParams.get("code_challenge_method")).toBe("S256");
  expect(toGitHub.searchParams.get("scope")).toBeNull();

  const callback = await call(`/callback/github?code=gh-code&state=${toGitHub.searchParams.get("state")}`, {
    headers: browser.header(),
  });
  expect(callback.status).toBe(302);
  return new URL(callback.headers.get("Location")!);
}

async function exchange(clientId: string, code: string, verifier: string): Promise<{ access_token: string }> {
  const response = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string };
}

async function mcp(token: string | undefined, method: string, params?: unknown): Promise<Response> {
  return call("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function toolResult(token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await mcp(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { isError: body.result.isError === true, text: body.result.content[0].text };
}

const VERIFIER = "v".repeat(64);

beforeEach(() => {
  mockOutbound(); // default: no outbound requests are expected
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the /mcp endpoint is closed without a token", () => {
  it("answers 401 with a pointer to the resource metadata", async () => {
    const response = await mcp(undefined, "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
    expect(await response.text()).not.toContain("teamsnap_");
  });

  it("rejects a made-up bearer token", async () => {
    const response = await mcp("not-a-real-token", "tools/list");
    expect(response.status).toBe(401);
  });

  it("publishes discovery metadata for the resource and the authorization server", async () => {
    const resource = (await (await call("/.well-known/oauth-protected-resource/mcp")).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(`${ORIGIN}/mcp`);
    const server = (await (await call("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(server.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(server.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(server.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("sign-in", () => {
  it("issues a working token to the allowlisted GitHub account, end to end", async () => {
    vi.restoreAllMocks();
    const outbound = mockOutbound(github("allowed-user"), teamsnap);
    const clientId = await registerClient();
    const browser = new Browser();

    const back = await signIn(browser, clientId, VERIFIER);
    expect(back.origin + back.pathname).toBe(CLIENT_REDIRECT);
    expect(back.searchParams.get("state")).toBe("client-state");
    const code = back.searchParams.get("code");
    expect(code).toBeTruthy();

    const { access_token } = await exchange(clientId, code!, VERIFIER);

    const list = await mcp(access_token, "tools/list");
    expect(list.status).toBe(200);
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((t) => t.name)).toContain("teamsnap_send_announcement");
    expect(tools.length).toBe(29);

    // Not linked to TeamSnap yet.
    const before = await toolResult(access_token, "teamsnap_auth_status");
    expect(JSON.parse(before.text).authenticated).toBe(false);
    const unlinked = await toolResult(access_token, "teamsnap_list_teams");
    expect(unlinked.isError).toBe(true);

    // Link TeamSnap through the tool + callback.
    const auth = JSON.parse((await toolResult(access_token, "teamsnap_auth")).text) as { authUrl: string };
    const authUrl = new URL(auth.authUrl);
    expect(authUrl.origin + authUrl.pathname).toBe("https://auth.teamsnap.com/oauth/authorize");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback/teamsnap`);
    const state = authUrl.searchParams.get("state")!;

    const linked = await call(`/callback/teamsnap?code=ts-code&state=${state}`);
    expect(linked.status).toBe(200);
    expect(await linked.text()).toContain("TeamSnap connected");

    // The state is single use.
    const replay = await call(`/callback/teamsnap?code=ts-code&state=${state}`);
    expect(replay.status).toBe(400);

    const after = JSON.parse((await toolResult(access_token, "teamsnap_auth_status")).text);
    expect(after).toMatchObject({ authenticated: true, user: { email: "coach@example.com" } });

    const teams = await toolResult(access_token, "teamsnap_list_teams");
    expect(teams.isError).toBe(false);
    expect(teams.text).toContain("Hawks");

    // Nothing readable is at rest: no client secret, and the TeamSnap tokens
    // and account details are ciphertext.
    const stored = await env.TEAMSNAP_KV.list();
    expect(stored.keys.map((k) => k.name)).toEqual(["creds:4242"]);
    for (const key of stored.keys) {
      const raw = (await env.TEAMSNAP_KV.get(key.name))!;
      for (const secret of ["ts-client-secret", "ts_access", "ts_refresh", "coach@example.com"]) {
        expect(raw).not.toContain(secret);
      }
      expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["ct", "iv", "v"]);
    }

    // Logout deletes the stored TeamSnap tokens.
    await toolResult(access_token, "teamsnap_logout");
    expect((await env.TEAMSNAP_KV.list({ prefix: "creds:" })).keys).toHaveLength(0);

    // The GitHub token exchange used PKCE and our secret; nothing else went out.
    const hosts = new Set(outbound.mock.calls.map(([input]) => new URL(input instanceof Request ? input.url : String(input)).host));
    expect([...hosts].sort()).toEqual(["api.github.com", "api.teamsnap.com", "auth.teamsnap.com", "github.com"]);
  });

  it("refuses a different account that holds the same username, and issues no code", async () => {
    vi.restoreAllMocks();
    // Same login as the allowed account, different numeric id: what a renamed
    // and re-registered username looks like.
    mockOutbound(github("allowed-user", 1));
    const clientId = await registerClient();
    const back = await signIn(new Browser(), clientId, VERIFIER);
    expect(back.origin + back.pathname).toBe(CLIENT_REDIRECT);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("still admits the allowed account after it has been renamed", async () => {
    vi.restoreAllMocks();
    mockOutbound(github("brand-new-name", 4242));
    const clientId = await registerClient();
    const back = await signIn(new Browser(), clientId, VERIFIER);
    expect(back.searchParams.get("error")).toBeNull();
    expect(back.searchParams.get("code")).toBeTruthy();
  });

  it("will not exchange a code with the wrong PKCE verifier, or the same code twice", async () => {
    vi.restoreAllMocks();
    mockOutbound(github("allowed-user"));
    const clientId = await registerClient();
    const tokenRequest = (code: string, verifier: string) =>
      call("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          redirect_uri: CLIENT_REDIRECT,
          code_verifier: verifier,
          resource: `${ORIGIN}/mcp`,
        }),
      });

    const first = (await signIn(new Browser(), clientId, VERIFIER)).searchParams.get("code")!;
    const wrongVerifier = await tokenRequest(first, "w".repeat(64));
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.text()).not.toContain("access_token");

    const second = (await signIn(new Browser(), clientId, VERIFIER)).searchParams.get("code")!;
    expect((await tokenRequest(second, VERIFIER)).status).toBe(200);
    const replay = await tokenRequest(second, VERIFIER);
    expect(replay.status).toBe(400);
    expect(await replay.text()).not.toContain("access_token");
  });

  it("returns access_denied when the user clicks Deny, without contacting GitHub", async () => {
    const clientId = await registerClient();
    const browser = new Browser();
    const consent = await call(await authorizeUrl(clientId, VERIFIER));
    browser.absorb(consent);
    const handle = handleFrom(await consent.text());
    const decision = await call("/authorize", {
      method: "POST",
      headers: { ...browser.header(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, decision: "deny" }),
    });
    expect(decision.status).toBe(302);
    expect(new URL(decision.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects an approval posted from a browser that never saw the consent page", async () => {
    const clientId = await registerClient();
    const consent = await call(await authorizeUrl(clientId, VERIFIER));
    const handle = handleFrom(await consent.text());
    const forged = await call("/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, // no binding cookie
      body: new URLSearchParams({ handle, decision: "approve" }),
    });
    expect(forged.status).toBe(400);
    expect(forged.headers.get("Location")).toBeNull();
  });

  it("rejects a GitHub callback in a browser that did not start the sign-in", async () => {
    vi.restoreAllMocks();
    const outbound = mockOutbound(github("allowed-user"));
    const clientId = await registerClient();
    const browser = new Browser();
    const consent = await call(await authorizeUrl(clientId, VERIFIER));
    browser.absorb(consent);
    const decision = await call("/authorize", {
      method: "POST",
      headers: { ...browser.header(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: handleFrom(await consent.text()), decision: "approve" }),
    });
    const state = new URL(decision.headers.get("Location")!).searchParams.get("state");
    const stolen = await call(`/callback/github?code=gh-code&state=${state}`); // no cookies
    expect(stolen.status).toBe(400);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("escapes a hostile client name on the consent page and forbids framing", async () => {
    const clientId = await registerClient(`<script>alert(1)</script>`);
    const consent = await call(await authorizeUrl(clientId, VERIFIER));
    const html = await consent.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    const csp = consent.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    // Scripts are forbidden outright, not merely absent from the markup.
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("script-src");
  });

  it("renders an unknown client locally instead of redirecting", async () => {
    const response = await call(await authorizeUrl("no-such-client", VERIFIER));
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
  });
});

describe("/callback/teamsnap", () => {
  it("rejects a state that was never issued, without exchanging the code", async () => {
    const response = await call(`/callback/teamsnap?code=abc&state=${"0".repeat(64)}`);
    expect(response.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects a callback with no state, and escapes nothing from the query into the page", async () => {
    const response = await call(`/callback/teamsnap?code=%3Cscript%3Ex%3C/script%3E`);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("<script>");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("configuration fails closed", () => {
  const good = { ...env } as Env;

  it("accepts a complete configuration", () => {
    const config = readConfig(good);
    expect(config.resource).toBe(`${ORIGIN}/mcp`);
    expect(config.allowedId).toBe("4242");
    expect(config.loginHint).toBe("allowed-user");
    expect(readConfig({ ...good, GITHUB_LOGIN_HINT: undefined }).loginHint).toBeNull();
  });

  it("refuses an empty allowlist, a list, a username, a non-https URL, or a missing secret", () => {
    expect(() => readConfig({ ...good, ALLOWED_GITHUB_ID: "" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, ALLOWED_GITHUB_ID: "1,2" })).toThrow(ConfigError);
    // A username is not accepted where the numeric id belongs.
    expect(() => readConfig({ ...good, ALLOWED_GITHUB_ID: "allowed-user" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, PUBLIC_URL: "http://mcp.example.test" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, PUBLIC_URL: "https://mcp.example.test/path" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, GITHUB_CLIENT_SECRET: "" })).toThrow(ConfigError);
  });

  it("refuses an encryption key that is missing, not base64, or not 32 bytes", () => {
    expect(() => readConfig({ ...good, TOKEN_ENCRYPTION_KEY: "" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, TOKEN_ENCRYPTION_KEY: "not base64!!" })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, TOKEN_ENCRYPTION_KEY: btoa("too short") })).toThrow(ConfigError);
    expect(() => readConfig({ ...good, TOKEN_ENCRYPTION_KEY: btoa("x".repeat(33)) })).toThrow(ConfigError);
  });

  it("names missing settings without echoing values", () => {
    try {
      readConfig({ ...good, TEAMSNAP_CLIENT_SECRET: "" });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect((error as Error).message).toContain("TEAMSNAP_CLIENT_SECRET");
      expect((error as Error).message).not.toContain("gh-client-secret");
    }
  });
});
