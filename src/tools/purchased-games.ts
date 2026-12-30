import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import { handle, READS_PSN } from "./common.js";

export function registerPurchasedGamesTool(
  server: McpServer,
  psn: PsnApi,
): void {
  server.registerTool(
    "psn_get_purchased_games",
    {
      title: "Get purchased games",
      annotations: READS_PSN,
      description:
        "List the authenticated account's digital PS4/PS5 game library, including " +
        "games never played. Returns names, artwork, platforms, product/title/entitlement " +
        "ids, and available active, downloadable, pre-order, and membership metadata. " +
        "May include free and PS Plus entitlements; this is not a payment history. " +
        "Only your own account is supported. Sorted by activation date, newest first " +
        "by default. Pass the returned nextOffset as offset to get another page. " +
        "Includes available play duration, play count, and first/last played dates " +
        "by title ID by default. Set includePlayTime to false to skip the lookup. " +
        "Missing play time does not imply zero time played.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
        platform: z
          .array(z.enum(["ps4", "ps5"]))
          .min(1)
          .max(2)
          .default(["ps4", "ps5"]),
        isActive: z
          .boolean()
          .default(true)
          .describe("Filter by active (true) or inactive (false) licenses."),
        membership: z
          .enum(["NONE", "PS_PLUS"])
          .optional()
          .describe(
            "NONE selects entitlements not from PS Plus, including free titles; " +
              "PS_PLUS selects PS Plus entitlements. Omit to include all membership types. " +
              "NONE may scan several library pages; offsets count matching entries, " +
              "and totals are returned only when the scan reaches the end.",
          ),
        sortDirection: z.enum(["asc", "desc"]).default("desc"),
        includePlayTime: z
          .boolean()
          .default(true)
          .describe(
            "Also look up play history (may require several requests). Durations are " +
              "ISO 8601 strings, e.g. PT12H30M. Lookup failures return playTimeError " +
              "alongside the purchased games.",
          ),
      }),
    },
    handle((options) => psn.getPurchasedGames(options)),
  );
}
