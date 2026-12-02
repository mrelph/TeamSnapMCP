import { describe, it, expect, vi, beforeEach } from "vitest";

// dynamodb.ts builds a real document client; replace its `send` so no request
// leaves the process. The SDK is resolved from aws/node_modules, the same copy
// the module under test loads.
process.env.AWS_REGION = "us-east-1";
const { DynamoDBDocumentClient } = await import("../../aws/node_modules/@aws-sdk/lib-dynamodb");
const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send") as unknown as ReturnType<typeof vi.fn>;

const { savePendingAuth, consumePendingAuth } = await import("../../aws/src/dynamodb.js");

const nowSeconds = () => Math.floor(Date.now() / 1000);
const lastInput = () => send.mock.calls.at(-1)![0].input as Record<string, any>;

describe("pending sign-in rows", () => {
  beforeEach(() => send.mockReset());

  it("are written under the v2 prefix with a ten-minute expiry", async () => {
    send.mockResolvedValue({});
    await savePendingAuth("abc", "id", "secret");
    const item = lastInput().Item;
    expect(item.userId).toBe("pending-v2#abc");
    expect(item.ttl).toBeGreaterThan(nowSeconds() + 590);
    expect(item.ttl).toBeLessThanOrEqual(nowSeconds() + 600);
  });

  it("are consumed with a delete that returns the old row, so only one caller can win", async () => {
    send.mockResolvedValue({ Attributes: { clientId: "id", clientSecret: "secret", ttl: nowSeconds() + 60 } });
    expect(await consumePendingAuth("abc")).toEqual({ clientId: "id", clientSecret: "secret" });
    expect(lastInput()).toMatchObject({ Key: { userId: "pending-v2#abc" }, ReturnValues: "ALL_OLD" });
    expect(send.mock.calls.at(-1)![0].constructor.name).toBe("DeleteCommand");

    // The loser of a race (or a replay) gets nothing back from the delete.
    send.mockResolvedValue({});
    expect(await consumePendingAuth("abc")).toBeNull();
  });

  it("are refused once expired, even though DynamoDB has not removed them yet", async () => {
    send.mockResolvedValue({ Attributes: { clientId: "id", clientSecret: "secret", ttl: nowSeconds() - 1 } });
    expect(await consumePendingAuth("abc")).toBeNull();
  });

  it("are refused without an expiry or with missing fields", async () => {
    send.mockResolvedValue({ Attributes: { clientId: "id", clientSecret: "secret" } });
    expect(await consumePendingAuth("abc")).toBeNull();
    send.mockResolvedValue({ Attributes: { clientId: "id", ttl: nowSeconds() + 60 } });
    expect(await consumePendingAuth("abc")).toBeNull();
  });

  it("never look up rows written under the pre-authentication prefix", async () => {
    send.mockResolvedValue({});
    await consumePendingAuth("legacy");
    expect(lastInput().Key.userId).not.toMatch(/^oauth#/);
  });
});
