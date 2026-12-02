import { describe, it, expect } from "vitest";
import { tools } from "../src/tools/index.js";
import { ENDPOINTS } from "../src/api/endpoints.js";

describe("tool schemas", () => {
  it("teamsnap_auth takes no arguments (secrets must not travel through chat)", () => {
    const auth = tools.find((t) => t.name === "teamsnap_auth");
    expect(auth).toBeDefined();
    expect(Object.keys(auth!.inputSchema.properties ?? {})).toEqual([]);
  });

  it("no tool accepts a secret or token as an argument", () => {
    for (const tool of tools) {
      for (const key of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(key, `${tool.name}.${key}`).not.toMatch(/secret|token|password/i);
      }
    }
  });
});

describe("endpoint path builders", () => {
  it("percent-encode ids so they cannot alter the request path", () => {
    expect(ENDPOINTS.eventById("12/../teams?x=1")).toBe("/events/12%2F..%2Fteams%3Fx%3D1");
    expect(ENDPOINTS.locationById("42")).toBe("/locations/42");
  });
});
