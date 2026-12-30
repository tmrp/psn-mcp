import { z } from "zod";
import type { NpServiceName, PsnApi } from "../../psn/api.js";
import { PsnApiError } from "../../psn/http.js";
import type {
  GameTrophyTitle,
  Trophy,
  TrophyCounts,
  TrophyTitle,
} from "../../psn/types.js";

export const npServiceNameParam = z
  .enum(["trophy", "trophy2"])
  .describe(
    'Trophy service: "trophy2" for PS5/PS VR2 titles, "trophy" for PS4 and earlier. ' +
      "Use the npServiceName reported by psn_find_game or psn_get_trophy_titles.",
  );

/** How the per-game trophy tools take a game: a title id, or a trophy set. */
export const gameReferenceParams = {
  titleId: z
    .string()
    .optional()
    .describe(
      'Game title id, e.g. "PPSA01325_00", as returned by ' +
        "psn_find_game, psn_get_played_games, psn_get_purchased_games, " +
        "and presence (npTitleId).",
    ),
  npCommunicationId: z
    .string()
    .optional()
    .describe(
      'Trophy set id, e.g. "NPWR20188_00", from psn_find_game or ' +
        "psn_get_trophy_titles. Use instead of titleId; requires " +
        "npServiceName.",
    ),
  npServiceName: npServiceNameParam.optional(),
};

export const trophyGroupIdParam = z
  .string()
  .default("all")
  .describe(
    'Trophy group: "all", "default" (the base game, which is what the ' +
      'platinum requires), or "001", "002"... for add-ons.',
  );

/** How a caller names one game: by title id, or by trophy set and service. */
export interface GameReference {
  /** A game title id; ignored when `npCommunicationId` names the trophy set. */
  titleId?: string;
  npCommunicationId?: string;
  npServiceName?: NpServiceName;
}

export type TrophyProgressApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getGameTrophyTitles"
  | "getTrophyGroups"
  | "getAllTitleTrophies"
  | "getAllEarnedTrophies"
>;

/** How the caller identified the game, checked before any PSN request. */
export function gameReference({
  titleId,
  npCommunicationId,
  npServiceName,
}: GameReference) {
  if (npCommunicationId) {
    if (!npServiceName) {
      throw new Error(
        "npServiceName is required with npCommunicationId. " +
          "psn_get_trophy_titles reports it for each game.",
      );
    }
    return { trophySet: { npCommunicationId, npServiceName } };
  }
  if (!titleId) {
    throw new Error(
      "Pass a titleId, or an npCommunicationId with its npServiceName.",
    );
  }
  return { titleId };
}

/**
 * Looks up the single trophy set a game title id maps to. PSN reports it only
 * for an account that has played the game, so each account is asked in turn
 * until one has.
 */
export async function trophySetForGame(
  psn: Pick<PsnApi, "getGameTrophyTitles">,
  accountIds: readonly string[],
  titleId: string,
) {
  let sets: GameTrophyTitle[] = [];
  for (const accountId of accountIds) {
    const response = await psn.getGameTrophyTitles(accountId, [titleId]);
    sets = (response.titles ?? []).flatMap((title) => title.trophyTitles ?? []);
    if (sets.length > 0) break;
  }
  if (sets.length === 0) {
    throw new Error(
      `No trophy set found for title id "${titleId}". The game may have no ` +
        "trophies, or this account may not have played it. " +
        "psn_get_trophy_titles lists the games an account has trophies in.",
    );
  }
  if (sets.length > 1) {
    throw new Error(
      `Title id "${titleId}" has ${sets.length} trophy sets. Call again with ` +
        "the npCommunicationId and npServiceName of one of them: " +
        sets
          .map(
            (set) =>
              `${set.trophyTitleName} (${set.npCommunicationId}, ${set.npServiceName})`,
          )
          .join("; "),
    );
  }
  return sets[0];
}

export function countByType(trophies: readonly Trophy[]): TrophyCounts {
  const counts: TrophyCounts = { bronze: 0, silver: 0, gold: 0, platinum: 0 };
  for (const { trophyType } of trophies) {
    if (trophyType in counts) counts[trophyType]++;
  }
  return counts;
}

/** Share of players who earned a trophy; -1 when PSN does not report one. */
export function earnedRate(trophy: Pick<Trophy, "trophyEarnedRate">): number {
  const rate = Number.parseFloat(trophy.trophyEarnedRate ?? "");
  return Number.isNaN(rate) ? -1 : rate;
}

/**
 * A user's earned state for each trophy in a set, or null when PSN has no
 * record of the user in it. PSN answers 404 for that; a set that does not
 * exist fails the requests for its name and definitions instead.
 */
export function earnedStates(
  psn: Pick<PsnApi, "getAllEarnedTrophies">,
  accountId: string,
  npCommunicationId: string,
  npServiceName: NpServiceName,
  trophyGroupId: string,
) {
  return psn
    .getAllEarnedTrophies(
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    )
    .catch((error: unknown) => {
      if (error instanceof PsnApiError && error.status === 404) return null;
      throw error;
    });
}

/** What names a trophy title and identifies it to the per-game tools. */
export function trophyTitleIds(title: TrophyTitle) {
  return {
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    npCommunicationId: title.npCommunicationId,
    npServiceName: title.npServiceName,
  };
}
