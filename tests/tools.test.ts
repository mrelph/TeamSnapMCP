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
  it("accept ordinary ids", () => {
    expect(ENDPOINTS.locationById("42")).toBe("/locations/42");
    expect(ENDPOINTS.eventById("362285015")).toBe("/events/362285015");
  });

  it("refuse ids that could change the request path", () => {
    for (const bad of ["..", ".", "12/../teams", "1?x=1", "1#x", "", " 1", "1%2F2"]) {
      expect(() => ENDPOINTS.eventById(bad), JSON.stringify(bad)).toThrow(/Invalid id/);
    }
  });
});
