/**
 * The JSON-RPC call the stdio wrapper makes to the remote (AWS) server.
 * Kept out of wrapper.ts so the retry rules can be tested without starting a
 * stdio server. packages/mcp-client carries its own copy of the same logic.
 */

interface MCPResponse {
  jsonrpc: string;
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The remote server refused the bearer token. Retrying cannot help. */
export class RemoteAuthError extends Error {
  constructor(public readonly status: number) {
    super(
      `The remote server rejected the bearer token (HTTP ${status}). ` +
        "Check that TEAMSNAP_MCP_TOKEN matches the MCP_AUTH_TOKEN on the deployed server."
    );
    this.name = "RemoteAuthError";
  }
}

export interface RemoteCallerOptions {
  endpoint: string;
  token: string;
  maxRetries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export type RemoteCaller = (method: string, params?: unknown, options?: { retry?: boolean }) => Promise<unknown>;

export function createRemoteCaller(opts: RemoteCallerOptions): RemoteCaller {
  const {
    endpoint,
    token,
    maxRetries = 3,
    retryDelayMs = 2000,
    timeoutMs = 30000,
    fetchImpl = fetch,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = (message: string) => console.error(message),
  } = opts;

  return async function callRemoteMCP(method, params, { retry = false } = {}) {
    let lastError: Error | undefined;
    // Only idempotent calls are retried. tools/call may be a write (send an
    // announcement, create an event): if the first attempt reached TeamSnap but
    // the response was lost, a blind retry would send it twice.
    const attempts = retry ? maxRetries : 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          signal: controller.signal,
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
        });

        // A refused token is not a cold start: the next attempt would be
        // refused too, so fail now with an error that says what to fix.
        if (response.status === 401 || response.status === 403) {
          throw new RemoteAuthError(response.status);
        }
        if (!response.ok) {
          throw new Error(`MCP request failed: ${response.status} ${response.statusText}`);
        }

        const data = (await response.json()) as MCPResponse;
        if (data.error) {
          throw new Error(data.error.message);
        }
        return data.result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        log(`Attempt ${attempt + 1}/${attempts} failed for ${method}: ${lastError.message}`);
        if (lastError instanceof RemoteAuthError) break;
        if (attempt < attempts - 1) {
          await sleep(retryDelayMs * (attempt + 1));
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }

    throw lastError;
  };
}
