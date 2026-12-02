import { TeamSnapCore } from "./core.js";
import type { ParsedItem } from "./types.js";

/**
 * The surface the tool handlers need from a TeamSnap client. Each runtime
 * supplies its own implementation with its own credential store: a local file
 * (src/api/client.ts), DynamoDB (aws/src/client.ts), or Workers KV
 * (worker/src/client.ts).
 *
 * This module is deliberately free of Node-only imports so the handlers can be
 * bundled for runtimes without a filesystem.
 */
export interface TeamSnapClientLike {
  isAuthenticated(): boolean;
  reloadCredentials(): void;
  getCore(): TeamSnapCore;
  getMe(): Promise<ParsedItem>;
  getTeams(): Promise<ParsedItem[]>;
  getTeam(teamId: string): Promise<ParsedItem>;
  getTeamMembers(teamId: string): Promise<ParsedItem[]>;
  getTeamEvents(teamId: string): Promise<ParsedItem[]>;
  getEvent(eventId: string): Promise<ParsedItem>;
  getAvailabilities(eventId: string): Promise<ParsedItem[]>;
  getMemberAvailabilities(memberId: string): Promise<ParsedItem[]>;
}

const NOT_AUTHENTICATED = "Not authenticated. Please run teamsnap_auth first.";

// A core with no credentials: every request rejects with "Not authenticated".
const unauthenticatedCore = new TeamSnapCore({
  getCredentials: () => null,
  onRefresh: async () => null,
});

/** Used until a runtime registers its client: behaves as "not signed in". */
const unauthenticatedClient: TeamSnapClientLike = {
  isAuthenticated: () => false,
  reloadCredentials: () => {},
  getCore: () => unauthenticatedCore,
  getMe: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getTeams: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getTeam: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getTeamMembers: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getTeamEvents: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getEvent: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getAvailabilities: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
  getMemberAvailabilities: async () => {
    throw new Error(NOT_AUTHENTICATED);
  },
};

let _client: TeamSnapClientLike = unauthenticatedClient;
let _resolver: (() => TeamSnapClientLike | undefined) | null = null;

/** The client for the current call: the resolver's, if one is set and has one, else the registered client. */
function currentClient(): TeamSnapClientLike {
  return _resolver?.() ?? _client;
}

/** The active client. Handlers import this; it forwards to whatever is registered. */
export const teamsnapClient = new Proxy({} as TeamSnapClientLike, {
  get(_target, prop, _receiver) {
    // Methods must run with the real client as `this`. Returned unbound, a call
    // like teamsnapClient.reloadCredentials() ran with the proxy as `this`, so
    // its assignments landed on the proxy's empty target: logout and
    // re-authentication never reached the client that makes the API calls.
    const client = currentClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

export function _setTeamSnapClient(c: TeamSnapClientLike): void {
  _client = c;
}

/**
 * For runtimes that serve concurrent requests in one process: look the client
 * up per call (for example from AsyncLocalStorage) instead of sharing one
 * registered instance. When the resolver returns nothing, the registered
 * client is used, which is the "not signed in" one unless a runtime set another.
 */
export function _setTeamSnapClientResolver(resolver: (() => TeamSnapClientLike | undefined) | null): void {
  _resolver = resolver;
}
