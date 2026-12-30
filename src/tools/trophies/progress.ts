import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../../psn/api.js";
import { handle, READS_PSN, userParam } from "../common.js";
import {
  countByType,
  earnedRate,
  earnedStates,
  gameReference,
  gameReferenceParams,
  trophyGroupIdParam,
  trophySetForGame,
  type GameReference,
  type TrophyProgressApi,
} from "./common.js";

export interface TrophyProgressOptions extends GameReference {
  status: "unearned" | "earned" | "all";
  trophyGroupId: string;
}

/**
 * A user's progress through one game's trophies: each trophy's definition
 * merged with whether the user earned it, plus counts overall and per group.
 * The counts cover every trophy in the requested group, whatever `status`
 * narrows the returned list to.
 */
export async function getTrophyProgress(
  psn: TrophyProgressApi,
  user: string,
  options: TrophyProgressOptions,
) {
  const game = gameReference(options);
  const accountId = await psn.resolveAccountId(user);
  const { npCommunicationId, npServiceName } =
    game.trophySet ?? (await trophySetForGame(psn, [accountId], game.titleId));

  const { status, trophyGroupId } = options;
  const [title, definitions, states] = await Promise.all([
    psn.getTrophyGroups(npCommunicationId, npServiceName),
    psn.getAllTitleTrophies(npCommunicationId, npServiceName, trophyGroupId),
    earnedStates(
      psn,
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
  ]);
  if (!states) {
    throw new Error(
      `PSN has no trophy record for this user in "${title.trophyTitleName}" ` +
        `(${npCommunicationId}): they have not played it, or have hidden it ` +
        "from their trophy list. psn_get_title_trophies lists its trophies.",
    );
  }

  const stateById = new Map(states.trophies.map((t) => [t.trophyId, t]));
  const all = definitions.trophies.map((definition) => {
    const state = stateById.get(definition.trophyId);
    // Icon urls are left to psn_get_title_trophies to keep this list compact.
    const { trophyIconUrl: _, ...trophy } = {
      ...definition,
      ...state,
      earned: state?.earned ?? false,
    };
    return trophy;
  });
  const earned = all.filter((trophy) => trophy.earned);
  const unearned = all.filter((trophy) => !trophy.earned);

  const groupNames = new Map(
    (title.trophyGroups ?? []).map((g) => [g.trophyGroupId, g.trophyGroupName]),
  );
  const groups = new Map<
    string,
    {
      trophyGroupId: string;
      trophyGroupName?: string;
      earnedCount: number;
      trophyCount: number;
    }
  >();
  for (const trophy of all) {
    const id = trophy.trophyGroupId ?? "default";
    const group = groups.get(id) ?? {
      trophyGroupId: id,
      trophyGroupName: groupNames.get(id),
      earnedCount: 0,
      trophyCount: 0,
    };
    group.trophyCount++;
    if (trophy.earned) group.earnedCount++;
    groups.set(id, group);
  }

  const trophies =
    status === "all"
      ? all
      : status === "earned"
        ? // Most recently earned first.
          earned.sort((a, b) =>
            (b.earnedDateTime ?? "").localeCompare(a.earnedDateTime ?? ""),
          )
        : // Most commonly earned first: usually the easiest to get next.
          unearned.sort((a, b) => earnedRate(b) - earnedRate(a));

  return {
    npCommunicationId,
    npServiceName,
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    earnedCount: earned.length,
    trophyCount: all.length,
    earnedTrophies: countByType(earned),
    definedTrophies: countByType(all),
    trophyGroups: [...groups.values()],
    status,
    trophies,
  };
}

export function registerTrophyProgressTool(
  server: McpServer,
  psn: PsnApi,
): void {
  server.registerTool(
    "psn_get_trophy_progress",
    {
      title: "Get a user's trophy progress in a game",
      annotations: READS_PSN,
      description:
        "See what a user has and hasn't earned in one game, in one call: every " +
        "trophy's name, description, type, and global rarity merged with whether " +
        "and when the user earned it, plus earned and total counts overall and per " +
        "trophy group. Returns the trophies still to earn by default, most commonly " +
        "earned first. Identify the game by titleId, or by npCommunicationId with " +
        "npServiceName. Prefer this over combining psn_get_title_trophies and " +
        "psn_get_earned_trophies; trophy icons are only in psn_get_title_trophies.",
      inputSchema: z.object({
        user: userParam.default("me"),
        ...gameReferenceParams,
        status: z
          .enum(["unearned", "earned", "all"])
          .default("unearned")
          .describe(
            "Which trophies to list: unearned (most commonly earned first), " +
              "earned (most recently earned first), or all (in trophy list order). " +
              "The counts cover every trophy in the requested group either way.",
          ),
        trophyGroupId: trophyGroupIdParam,
      }),
    },
    handle(({ user, ...options }) => getTrophyProgress(psn, user, options)),
  );
}
