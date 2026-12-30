import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../../psn/api.js";
import { handle, READS_PSN, userParam } from "../common.js";
import { npServiceNameParam } from "./common.js";
import { registerTrophyProgressTool } from "./progress.js";
import { registerRecentTrophiesTool } from "./recent.js";
import { registerClosestPlatinumsTool } from "./closest-platinums.js";
import { registerCompareTrophiesTool } from "./comparison.js";

export function registerTrophyTools(server: McpServer, psn: PsnApi): void {
  server.registerTool(
    "psn_get_trophy_summary",
    {
      title: "Get trophy summary",
      annotations: READS_PSN,
      description:
        "Get a user's overall trophy summary: trophy level, tier, progress to next " +
        "level, and total bronze/silver/gold/platinum counts.",
      inputSchema: z.object({ user: userParam.default("me") }),
    },
    handle(async ({ user }) =>
      psn.getTrophySummary(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_get_trophy_titles",
    {
      title: "Get trophy titles",
      annotations: READS_PSN,
      description:
        "List the games a user has earned trophies in, ordered by most recently " +
        "played, with per-game progress and earned counts. Returns each game's " +
        "npCommunicationId and npServiceName for use with the trophy detail tools.",
      inputSchema: z.object({
        user: userParam.default("me"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(800)
          .default(50)
          .describe("Max titles to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, limit, offset }) => {
      const page = await psn.getTrophyTitles(
        await psn.resolveAccountId(user),
        limit,
        offset,
      );
      return {
        ...page,
        // The two icon urls would be half of the list.
        trophyTitles: (page.trophyTitles ?? []).map(
          ({ trophyTitleIconUrl: _, platinumTrophyIconUrl: __, ...title }) =>
            title,
        ),
      };
    }),
  );

  server.registerTool(
    "psn_get_title_trophies",
    {
      title: "Get a game's trophy list",
      annotations: READS_PSN,
      description:
        "Get the full trophy list defined for a game (names, descriptions, types, " +
        "groups). Get npCommunicationId and npServiceName from psn_find_game or " +
        "psn_get_trophy_titles.",
      inputSchema: z.object({
        npCommunicationId: z
          .string()
          .describe('Trophy set id, e.g. "NPWR20188_00".'),
        npServiceName: npServiceNameParam,
        trophyGroupId: z
          .string()
          .default("all")
          .describe(
            'Trophy group: "all", "default" (base game), or "001", "002"... for DLC.',
          ),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    },
    handle(
      ({ npCommunicationId, npServiceName, trophyGroupId, limit, offset }) =>
        psn.getTitleTrophies(
          npCommunicationId,
          npServiceName,
          trophyGroupId,
          limit,
          offset,
        ),
    ),
  );

  server.registerTool(
    "psn_get_earned_trophies",
    {
      title: "Get a user's earned trophies for a game",
      annotations: READS_PSN,
      description:
        "Get which trophies a user has earned in a specific game, including earned " +
        "timestamps and global rarity. This returns ids and earned state only; " +
        "psn_get_trophy_progress returns them merged with trophy names and descriptions.",
      inputSchema: z.object({
        user: userParam.default("me"),
        npCommunicationId: z
          .string()
          .describe('Trophy set id, e.g. "NPWR20188_00".'),
        npServiceName: npServiceNameParam,
        trophyGroupId: z.string().default("all"),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    },
    handle(
      async ({
        user,
        npCommunicationId,
        npServiceName,
        trophyGroupId,
        limit,
        offset,
      }) =>
        psn.getEarnedTrophies(
          await psn.resolveAccountId(user),
          npCommunicationId,
          npServiceName,
          trophyGroupId,
          limit,
          offset,
        ),
    ),
  );

  registerTrophyProgressTool(server, psn);
  registerRecentTrophiesTool(server, psn);
  registerClosestPlatinumsTool(server, psn);
  registerCompareTrophiesTool(server, psn);
}
