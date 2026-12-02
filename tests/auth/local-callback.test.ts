import { describe, it, expect } from "vitest";

process.env.TEAMSNAP_CALLBACK_PORT = "18374";
const { startOAuthFlow } = await import("../../src/auth/oauth.js");

const base = "http://127.0.0.1:18374";

describe("local OAuth callback listener", () => {
  it("ignores stray requests and keeps waiting for the real callback", async () => {
    const { authUrl, waitForCallback } = await startOAuthFlow({ clientId: "id", clientSecret: "secret" });
    const state = new URL(authUrl).searchParams.get("state")!;

    let settled: "pending" | "resolved" | "rejected" = "pending";
    const outcome = waitForCallback().then(
      () => (settled = "resolved"),
      (err: Error) => {
        settled = "rejected";
        return err;
      }
    );
    await new Promise((r) => setTimeout(r, 100)); // let the listener bind

    // A request with the wrong state, one with none, and one to another path.
    expect((await fetch(`${base}/callback?code=x&state=${"0".repeat(32)}`)).status).toBe(400);
    expect((await fetch(`${base}/callback?code=x`)).status).toBe(400);
    expect((await fetch(`${base}/callback?error=access_denied`)).status).toBe(400);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe("pending");

    // The genuine callback (here: the user declined) still ends the flow.
    const real = await fetch(`${base}/callback?error=access_denied&state=${state}`);
    expect(real.status).toBe(400);
    const err = await outcome;
    expect(settled).toBe("rejected");
    expect(String(err)).toContain("access_denied");
  });

  it("does not reflect markup from the error parameter", async () => {
    const { authUrl, waitForCallback } = await startOAuthFlow({ clientId: "id", clientSecret: "secret" });
    const state = new URL(authUrl).searchParams.get("state")!;
    const outcome = waitForCallback().catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 100));
    const res = await fetch(`${base}/callback?error=${encodeURIComponent("<script>x</script>")}&state=${state}`);
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    await outcome;
  });
});
