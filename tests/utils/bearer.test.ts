import { describe, it, expect } from "vitest";
import { isAuthorizedBearer } from "../../src/utils/bearer.js";

const TOKEN = "a".repeat(40);

describe("isAuthorizedBearer", () => {
  it("accepts the exact token, case-insensitive scheme", () => {
    expect(isAuthorizedBearer(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorizedBearer(`bearer ${TOKEN}`, TOKEN)).toBe(true);
  });
  it("rejects a wrong, missing, or malformed header", () => {
    expect(isAuthorizedBearer(`Bearer ${"b".repeat(40)}`, TOKEN)).toBe(false);
    expect(isAuthorizedBearer(undefined, TOKEN)).toBe(false);
    expect(isAuthorizedBearer("", TOKEN)).toBe(false);
    expect(isAuthorizedBearer(TOKEN, TOKEN)).toBe(false);
    expect(isAuthorizedBearer(`Basic ${TOKEN}`, TOKEN)).toBe(false);
  });
  it("fails closed when no token, or a short token, is configured", () => {
    expect(isAuthorizedBearer(`Bearer ${TOKEN}`, undefined)).toBe(false);
    expect(isAuthorizedBearer("Bearer ", "")).toBe(false);
    expect(isAuthorizedBearer("Bearer short", "short")).toBe(false);
  });
});
