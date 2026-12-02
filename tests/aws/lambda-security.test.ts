import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

const pendingAuth = new Map<string, { clientId: string; clientSecret: string }>();

vi.mock("../../aws/src/dynamodb.js", () => ({
  saveCredentials: vi.fn(async () => {}),
  loadCredentials: vi.fn(async () => null),
  clearCredentials: vi.fn(async () => {}),
  savePendingAuth: vi.fn(async (state: string, clientId: string, clientSecret: string) => {
    pendingAuth.set(state, { clientId, clientSecret });
  }),
  getPendingAuth: vi.fn(async (state: string) => pendingAuth.get(state) ?? null),
  deletePendingAuth: vi.fn(async (state: string) => {
    pendingAuth.delete(state);
  }),
}));

const { handler } = await import("../../aws/src/lambda.js");

const TOKEN = "t".repeat(48);

function event(opts: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  return {
    rawPath: opts.path,
    rawQueryString: new URLSearchParams(opts.query ?? {}).toString(),
    headers: opts.headers ?? {},
    queryStringParameters: opts.query,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    requestContext: {
      domainName: "example.execute-api.us-east-1.amazonaws.com",
      stage: "$default",
      http: { method: opts.method, path: opts.path },
    },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  return (await handler(e)) as APIGatewayProxyStructuredResultV2;
}

const originalFetch = globalThis.fetch;

describe("Lambda /mcp authentication", () => {
  beforeEach(() => {
    pendingAuth.clear();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("unexpected network call");
    }) as typeof globalThis.fetch;
  });
  afterEach(() => {
    delete process.env.MCP_AUTH_TOKEN;
    globalThis.fetch = originalFetch;
  });

  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  it("refuses everything when MCP_AUTH_TOKEN is not configured", async () => {
    const res = await call(event({ method: "POST", path: "/mcp", body: listTools }));
    expect(res.statusCode).toBe(503);
  });

  it("returns 401 without a bearer token or with a wrong one", async () => {
    process.env.MCP_AUTH_TOKEN = TOKEN;
    const none = await call(event({ method: "POST", path: "/mcp", body: listTools }));
    expect(none.statusCode).toBe(401);
    const wrong = await call(
      event({ method: "POST", path: "/mcp", body: listTools, headers: { authorization: `Bearer ${"x".repeat(48)}` } })
    );
    expect(wrong.statusCode).toBe(401);
    expect(String(wrong.body)).not.toContain("teamsnap_");
  });

  it("serves tools/list with the correct bearer token", async () => {
    process.env.MCP_AUTH_TOKEN = TOKEN;
    const res = await call(
      event({ method: "POST", path: "/mcp", body: listTools, headers: { authorization: `Bearer ${TOKEN}` } })
    );
    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(String(res.body));
    expect(parsed.result.tools.length).toBeGreaterThan(20);
  });

  it("returns a JSON-RPC parse error for a malformed body instead of throwing", async () => {
    process.env.MCP_AUTH_TOKEN = TOKEN;
    const e = event({ method: "POST", path: "/mcp", headers: { authorization: `Bearer ${TOKEN}` } });
    e.body = "{not json";
    const res = await call(e);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(String(res.body)).error.code).toBe(-32700);
  });
});

describe("Lambda /callback hardening", () => {
  beforeEach(() => {
    pendingAuth.clear();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("unexpected network call");
    }) as typeof globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("escapes a reflected OAuth error", async () => {
    const res = await call(
      event({ method: "GET", path: "/callback", query: { error: "<script>alert(1)</script>" } })
    );
    expect(res.statusCode).toBe(400);
    expect(String(res.body)).not.toContain("<script>");
    expect(String(res.body)).toContain("&lt;script&gt;");
  });

  it("rejects a callback with no state, without exchanging the code", async () => {
    const res = await call(event({ method: "GET", path: "/callback", query: { code: "abc" } }));
    expect(res.statusCode).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects a callback whose state was never issued, without exchanging the code", async () => {
    const res = await call(event({ method: "GET", path: "/callback", query: { code: "abc", state: "deadbeef" } }));
    expect(res.statusCode).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not log the callback query string", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await call(event({ method: "GET", path: "/callback", query: { code: "secret-code", state: "deadbeef" } }));
    expect(log.mock.calls.flat().join(" ")).not.toContain("secret-code");
    log.mockRestore();
  });
});
