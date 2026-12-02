import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.DYNAMODB_TABLE || "teamsnap-mcp-tokens";

export interface StoredCredentials {
  userId: string; // "user#default" for single user, or user-specific
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  teamsnapUserId?: string;
  teamsnapEmail?: string;
  clientId: string;
  clientSecret: string;
  createdAt: number;
  updatedAt: number;
}

export async function saveCredentials(credentials: Omit<StoredCredentials, "userId" | "createdAt" | "updatedAt">): Promise<void> {
  const now = Date.now();
  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      userId: "user#default",
      ...credentials,
      createdAt: now,
      updatedAt: now,
    },
  }));
}

export async function loadCredentials(): Promise<StoredCredentials | null> {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { userId: "user#default" },
  }));
  return (result.Item as StoredCredentials) || null;
}

export async function clearCredentials(): Promise<void> {
  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { userId: "user#default" },
  }));
}

// Pending sign-ins. The key prefix was changed from "oauth#" when the /mcp
// bearer check was introduced: rows written by earlier versions (which anyone
// could create through the then-open endpoint) are simply never looked up.
const PENDING_PREFIX = "pending-v2#";
const PENDING_TTL_SECONDS = 600;

export async function savePendingAuth(state: string, clientId: string, clientSecret: string): Promise<void> {
  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      userId: `${PENDING_PREFIX}${state}`,
      clientId,
      clientSecret,
      createdAt: Date.now(),
      ttl: Math.floor(Date.now() / 1000) + PENDING_TTL_SECONDS,
    },
  }));
}

/**
 * Take a pending sign-in, at most once. The delete returns the row it removed,
 * so two callbacks racing on the same state cannot both get it. Expiry is
 * checked here as well: DynamoDB removes expired rows lazily (it can take days),
 * so the `ttl` attribute alone does not enforce the ten-minute window.
 */
export async function consumePendingAuth(state: string): Promise<{ clientId: string; clientSecret: string } | null> {
  const result = await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { userId: `${PENDING_PREFIX}${state}` },
    ReturnValues: "ALL_OLD",
  }));
  const row = result.Attributes;
  if (!row) return null;
  if (typeof row.ttl !== "number" || row.ttl < Math.floor(Date.now() / 1000)) return null;
  if (typeof row.clientId !== "string" || typeof row.clientSecret !== "string") return null;
  return { clientId: row.clientId, clientSecret: row.clientSecret };
}
