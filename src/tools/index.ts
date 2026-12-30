import type { McpServer } from "@modelcontextprotocol/server";
import type { PsnApi } from "../psn/api.js";
import type { TokenManager } from "../psn/auth.js";
import type { PsnStore } from "../psn/store.js";
import { registerAuthTools } from "./auth.js";
import { registerProfileTools } from "./profiles.js";
import { registerFriendTools } from "./friends.js";
import { registerFindGameTool } from "./find-game.js";
import { registerTrophyTools } from "./trophies/index.js";
import { registerPlayHistoryTools } from "./play-history.js";
import { registerPurchasedGamesTool } from "./purchased-games.js";
import { registerBacklogTool } from "./backlog.js";
import { registerWishlistTool } from "./wishlist.js";
import { registerStoreTools } from "./store.js";

export function registerTools(
  server: McpServer,
  psn: PsnApi,
  store: PsnStore,
  tokens: TokenManager,
): void {
  registerAuthTools(server, tokens);
  registerProfileTools(server, psn);
  registerFriendTools(server, psn);
  registerFindGameTool(server, psn);
  registerTrophyTools(server, psn);
  registerPlayHistoryTools(server, psn);
  registerPurchasedGamesTool(server, psn);
  registerBacklogTool(server, psn);
  registerWishlistTool(server, psn);
  registerStoreTools(server, store);
}
