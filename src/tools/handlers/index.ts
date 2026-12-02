import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { error, type ToolArgs } from "./common.js";
import { handleAuth, handleAuthStatus, handleLogout } from "./auth.js";
import { handleDataToolCall } from "./data.js";

/** Tool router for the local stdio server: local sign-in plus the shared data tools. */
export async function handleToolCall(name: string, args: ToolArgs): Promise<CallToolResult> {
  try {
    switch (name) {
      case "teamsnap_auth":
        return handleAuth(args);
      case "teamsnap_auth_status":
        return handleAuthStatus();
      case "teamsnap_logout":
        return handleLogout();
      default:
        return handleDataToolCall(name, args);
    }
  } catch (err) {
    return error(err instanceof Error ? err.message : String(err));
  }
}
