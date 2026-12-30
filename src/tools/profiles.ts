import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import { handle, READS_PSN, userParam } from "./common.js";

export function registerProfileTools(server: McpServer, psn: PsnApi): void {
  server.registerTool(
    "psn_get_profile",
    {
      title: "Get PSN profile",
      annotations: READS_PSN,
      description:
        "Get a PlayStation Network user's profile: online id, about-me, avatars, " +
        "languages, and PS Plus / verification status.",
      inputSchema: z.object({ user: userParam.default("me") }),
    },
    handle(async ({ user }) =>
      psn.getProfile(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_search_players",
    {
      title: "Search PSN players",
      annotations: READS_PSN,
      description:
        "Search PlayStation Network for players by name. Returns matching online ids, " +
        "account ids, and avatars. Useful for finding a user's account id.",
      inputSchema: z.object({
        query: z.string().describe("Name or online id to search for."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Max results."),
      }),
    },
    handle(async ({ query, limit }) => {
      const res = await psn.searchPlayers(query, limit);
      const results = res.domainResponses[0]?.results ?? [];
      return results
        .map((r) => r.socialMetadata)
        .filter(Boolean)
        .map((m) => ({
          onlineId: m!.onlineId,
          accountId: m!.accountId,
          verifiedUserName: m!.verifiedUserName || undefined,
          avatarUrl: m!.avatarUrl,
          isPsPlus: m!.isPsPlus,
        }));
    }),
  );
}
