import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chooseAuthToken, lambdaEnvironment, authTokenMessage } = require("../../aws/scripts/deploy-lib.cjs") as {
  chooseAuthToken: (
    exported: string | undefined,
    existing: Record<string, string> | null,
    generate: () => string
  ) => { token: string; source: "provided" | "kept" | "generated" };
  lambdaEnvironment: (input: {
    existing: Record<string, string> | null;
    env: Record<string, string | undefined>;
    tableName: string;
    token: string;
  }) => { variables: Record<string, string>; missing: string[] };
  authTokenMessage: (authToken: { token: string; source: string }, isTTY: boolean) => string[];
};

const EXISTING = "e".repeat(64);
const EXPORTED = "x".repeat(64);
const GENERATED = "g".repeat(64);
const generate = () => GENERATED;

describe("deploy: which auth token the Lambda gets", () => {
  it("uses an exported token over the one on the Lambda", () => {
    expect(chooseAuthToken(EXPORTED, { MCP_AUTH_TOKEN: EXISTING }, generate)).toEqual({ token: EXPORTED, source: "provided" });
  });

  it("keeps the token on the Lambda when none is exported", () => {
    expect(chooseAuthToken(undefined, { MCP_AUTH_TOKEN: EXISTING }, generate)).toEqual({ token: EXISTING, source: "kept" });
  });

  it("generates one for a new function, or when the existing one is missing or too short", () => {
    expect(chooseAuthToken(undefined, null, generate).source).toBe("generated");
    expect(chooseAuthToken(undefined, {}, generate).source).toBe("generated");
    expect(chooseAuthToken(undefined, { MCP_AUTH_TOKEN: "short" }, generate)).toEqual({ token: GENERATED, source: "generated" });
  });
});

describe("deploy: the Lambda's environment", () => {
  const base = { tableName: "tbl", token: EXISTING };

  it("keeps the client credentials already on the Lambda when none are exported", () => {
    const { variables, missing } = lambdaEnvironment({
      ...base,
      existing: { TEAMSNAP_CLIENT_ID: "id-on-lambda", TEAMSNAP_CLIENT_SECRET: "secret-on-lambda", MCP_AUTH_TOKEN: EXISTING },
      env: {},
    });
    expect(variables.TEAMSNAP_CLIENT_ID).toBe("id-on-lambda");
    expect(variables.TEAMSNAP_CLIENT_SECRET).toBe("secret-on-lambda");
    expect(missing).toEqual([]);
  });

  it("lets exported credentials replace the ones on the Lambda", () => {
    const { variables } = lambdaEnvironment({
      ...base,
      existing: { TEAMSNAP_CLIENT_ID: "old", TEAMSNAP_CLIENT_SECRET: "old" },
      env: { TEAMSNAP_CLIENT_ID: "new-id", TEAMSNAP_CLIENT_SECRET: "new-secret" },
    });
    expect(variables.TEAMSNAP_CLIENT_ID).toBe("new-id");
    expect(variables.TEAMSNAP_CLIENT_SECRET).toBe("new-secret");
  });

  it("carries over variables it does not manage", () => {
    const { variables } = lambdaEnvironment({ ...base, existing: { BASE_URL: "https://example.invalid" }, env: {} });
    expect(variables.BASE_URL).toBe("https://example.invalid");
  });

  it("always sets the table and the chosen token", () => {
    const { variables } = lambdaEnvironment({
      tableName: "tbl",
      token: EXPORTED,
      existing: { DYNAMODB_TABLE: "stale", MCP_AUTH_TOKEN: EXISTING },
      env: {},
    });
    expect(variables.DYNAMODB_TABLE).toBe("tbl");
    expect(variables.MCP_AUTH_TOKEN).toBe(EXPORTED);
  });

  it("reports credentials that are neither exported nor on the Lambda", () => {
    const { variables, missing } = lambdaEnvironment({ ...base, existing: null, env: { TEAMSNAP_CLIENT_ID: "id" } });
    expect(missing).toEqual(["TEAMSNAP_CLIENT_SECRET"]);
    expect(variables.TEAMSNAP_CLIENT_SECRET).toBe("");
  });
});

describe("deploy: what is printed about the token", () => {
  it("prints a generated token only to a terminal", () => {
    const generated = { token: GENERATED, source: "generated" };
    expect(authTokenMessage(generated, true).join("\n")).toContain(GENERATED);
    expect(authTokenMessage(generated, false).join("\n")).not.toContain(GENERATED);
  });

  it("never prints a kept or provided token, and says where to find a kept one", () => {
    const kept = authTokenMessage({ token: EXISTING, source: "kept" }, true).join("\n");
    expect(kept).not.toContain(EXISTING);
    expect(kept).toContain("Lambda's configuration");
    expect(authTokenMessage({ token: EXPORTED, source: "provided" }, true).join("\n")).not.toContain(EXPORTED);
  });
});
