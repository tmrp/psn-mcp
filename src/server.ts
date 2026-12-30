import { McpServer } from "@modelcontextprotocol/server";
import type { TokenManager } from "./psn/auth.js";
import type { PsnApi } from "./psn/api.js";
import type { PsnStore } from "./psn/store.js";
import { registerTools } from "./tools/index.js";

/**
 * What the server tells a model about itself when a client connects. Clients
 * that load tool definitions on demand show a model only the tool names until
 * it looks one up, so this is the text that says when the server is the right
 * one and where to start. It is sent on every connection: keep it short.
 */
export const SERVER_INSTRUCTIONS = [
  "PlayStation Network data for the signed-in account and the players it can " +
    "see: profiles, friends and who is online, trophies, play time, the " +
    "purchased game library, and the wishlist. It also reads the public " +
    "PlayStation Store: search, prices, deals, and star ratings. Nothing here " +
    "changes the account or makes a purchase.",

  'Tools that take `user` default to "me", the signed-in account, and also ' +
    "accept a PSN online id (username) or a numeric account id.",

  "For a question about one game, call psn_find_game with its name first. It " +
    "returns the titleId, npCommunicationId, and npServiceName that the " +
    "per-game tools take, along with play time and trophy progress, so there " +
    "is no need to page through psn_get_played_games or psn_get_trophy_titles " +
    "for an id. Set includePurchased to answer whether the user owns a game.",

  "The store tools (psn_search_store, psn_get_store_deals, " +
    "psn_get_store_product) work without signing in. Everything else needs a " +
    "PSN sign-in. When a tool reports that no NPSSO token is configured, or " +
    "that the token is expired or invalid, call psn_begin_login, which opens " +
    "a browser window, and ask the user to sign in there and tell you when " +
    "they have. Only then call psn_complete_login, which fails until the " +
    "sign-in is finished.",

  "What can be seen of another player follows their PSN privacy settings. An " +
    "HTTP 403 most likely means the player hides that data from this account, " +
    "so report that rather than retrying.",
].join("\n\n");

/** Build a protocol server for one negotiated MCP connection. */
export function createPsnMcpServer(
  version: string,
  psn: PsnApi,
  store: PsnStore,
  tokens: TokenManager,
): McpServer {
  const server = new McpServer(
    { name: "psn-mcp", version },
    {
      instructions: SERVER_INSTRUCTIONS,
      // The catalog is fixed for a given package version and contains no
      // user-specific data, so modern clients may safely share a short cache.
      cacheHints: {
        "server/discover": { ttlMs: 300_000, cacheScope: "public" },
        "tools/list": { ttlMs: 300_000, cacheScope: "public" },
      },
    },
  );
  registerTools(server, psn, store, tokens);
  return server;
}
