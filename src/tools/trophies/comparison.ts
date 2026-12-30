import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../../psn/api.js";
import type { Trophy } from "../../psn/types.js";
import { handle, READS_PSN, userParam } from "../common.js";
import { resolvePlayers } from "../players.js";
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

export interface CompareTrophiesOptions extends GameReference {
  trophyGroupId: string;
}

/**
 * Two users' trophies in one game: the trophies each has earned that the
 * other has not, most commonly earned first, with each user's earned counts
 * and how many trophies both or neither have.
 */
export async function compareTrophies(
  psn: TrophyProgressApi & Pick<PsnApi, "getOwnAccountId">,
  user: string,
  otherUser: string,
  options: CompareTrophiesOptions,
) {
  const game = gameReference(options);
  const { accountId, otherAccountId } = await resolvePlayers(
    psn,
    user,
    otherUser,
  );
  const { npCommunicationId, npServiceName } =
    game.trophySet ??
    (await trophySetForGame(psn, [accountId, otherAccountId], game.titleId));

  const { trophyGroupId } = options;
  const [title, definitions, states, otherStates] = await Promise.all([
    psn.getTrophyGroups(npCommunicationId, npServiceName),
    psn.getAllTitleTrophies(npCommunicationId, npServiceName, trophyGroupId),
    earnedStates(
      psn,
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
    earnedStates(
      psn,
      otherAccountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
  ]);
  if (!states || !otherStates) {
    throw new Error(
      `PSN has no trophy record for "${states ? otherUser : user}" in ` +
        `"${title.trophyTitleName}" (${npCommunicationId}): they have not ` +
        "played this version of the game, or have hidden it from their trophy " +
        "list. A game's PS4 and PS5 versions have separate trophy sets; " +
        "psn_find_game lists the ones a user has.",
    );
  }

  const earnedById = (trophies: readonly Trophy[]) =>
    new Map(
      trophies.filter((t) => t.earned).map((t) => [t.trophyId, t] as const),
    );
  const earned = earnedById(states.trophies);
  const otherEarned = earnedById(otherStates.trophies);
  const earnedBy = (by: Map<number, Trophy>) =>
    definitions.trophies.filter((trophy) => by.has(trophy.trophyId));
  const userTrophies = earnedBy(earned);
  const otherUserTrophies = earnedBy(otherEarned);

  /** What one user earned and the other did not, most commonly earned first. */
  const earnedOnlyBy = (
    trophies: readonly Trophy[],
    by: Map<number, Trophy>,
    notBy: Map<number, Trophy>,
  ) =>
    trophies
      .filter((trophy) => !notBy.has(trophy.trophyId))
      .map((definition) => {
        // Icon urls are left to psn_get_title_trophies to keep these compact.
        const {
          trophyIconUrl: _,
          earned: __,
          ...trophy
        } = { ...definition, ...by.get(definition.trophyId) };
        return trophy;
      })
      .sort((a, b) => earnedRate(b) - earnedRate(a));
  const earnedByBothCount = userTrophies.filter((trophy) =>
    otherEarned.has(trophy.trophyId),
  ).length;

  return {
    npCommunicationId,
    npServiceName,
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    trophyCount: definitions.trophies.length,
    user: {
      user,
      earnedCount: userTrophies.length,
      earnedTrophies: countByType(userTrophies),
    },
    otherUser: {
      user: otherUser,
      earnedCount: otherUserTrophies.length,
      earnedTrophies: countByType(otherUserTrophies),
    },
    earnedByBothCount,
    earnedByNeitherCount:
      definitions.trophies.length -
      userTrophies.length -
      otherUserTrophies.length +
      earnedByBothCount,
    earnedOnlyByUser: earnedOnlyBy(userTrophies, earned, otherEarned),
    earnedOnlyByOtherUser: earnedOnlyBy(otherUserTrophies, otherEarned, earned),
  };
}

export function registerCompareTrophiesTool(
  server: McpServer,
  psn: PsnApi,
): void {
  server.registerTool(
    "psn_compare_trophies",
    {
      title: "Compare two users' trophies in a game",
      annotations: READS_PSN,
      description:
        "Compare two users' trophies in one game, in one call: the trophies " +
        "each has earned that the other has not, with names, descriptions, " +
        "types, global rarity, and when they were earned, most commonly earned " +
        "first, plus each user's earned counts and how many trophies both or " +
        "neither have. Identify the game by titleId, or by npCommunicationId " +
        "with npServiceName. Both users need a trophy record in that trophy " +
        "set, and a game's PS4 and PS5 versions have separate sets; the other " +
        "user's trophies must also be visible to you.",
      inputSchema: z.object({
        user: userParam.default("me"),
        otherUser: z
          .string()
          .describe(
            "The PSN user to compare with: an online id (username) or a " +
              "numeric account id.",
          ),
        ...gameReferenceParams,
        trophyGroupId: trophyGroupIdParam,
      }),
    },
    handle(({ user, otherUser, ...options }) =>
      compareTrophies(psn, user, otherUser, options),
    ),
  );
}
