import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isAccountSpecificError, type PsnApi } from "../../psn/api.js";
import { mapWithConcurrency } from "../../psn/concurrency.js";
import type { Trophy, TrophyCounts, TrophyTitle } from "../../psn/types.js";
import { handle, READS_PSN, userParam } from "../common.js";
import { countByType, earnedRate, trophyTitleIds } from "./common.js";

/**
 * The most games read for one look at the closest platinums. Each costs a
 * request, so this keeps a very long trophy list within the time a client
 * waits for a tool.
 */
const PLATINUM_GAME_LIMIT = 200;
/** Per-game trophy requests in flight at once. */
const PLATINUM_CONCURRENCY = 6;

export interface ClosestPlatinumsOptions {
  sortBy: "remaining" | "rarity";
  limit: number;
}

type ClosestPlatinumsApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getAllTrophyTitles"
  | "getAllEarnedTrophies"
  | "getAllTitleTrophies"
>;

function totalCount({ bronze, silver, gold, platinum }: TrophyCounts): number {
  return bronze + silver + gold + platinum;
}

/** How many trophies a user has left in a whole set, add-ons included. */
function unearnedCount(title: TrophyTitle): number {
  return totalCount(title.definedTrophies) - totalCount(title.earnedTrophies);
}

/**
 * The platinums a user is closest to: the games they have earned a trophy in
 * but not the platinum, by how many trophies it still takes or by how rare the
 * rarest of those is.
 *
 * A platinum takes only the base game's trophies, while the trophy list counts
 * add-ons too. So the base game's trophies are read for each game that could
 * make the list. `unfinishedCount` covers every such platinum, whatever
 * `limit` narrows the list to.
 */
export async function getClosestPlatinums(
  psn: ClosestPlatinumsApi,
  user: string,
  { sortBy, limit }: ClosestPlatinumsOptions,
) {
  const accountId = await psn.resolveAccountId(user);
  const unfinished = (await psn.getAllTrophyTitles(accountId))
    .filter(
      ({ definedTrophies, earnedTrophies }) =>
        definedTrophies.platinum > 0 &&
        earnedTrophies.platinum === 0 &&
        totalCount(earnedTrophies) > 0,
    )
    .sort((a, b) => unearnedCount(a) - unearnedCount(b));

  // Without add-ons the list's counts are the base game's, so those games are
  // already in order and the ones past `limit` cannot make the list. Rarity is
  // known only once a game is read.
  const ruledOut = new Set(
    sortBy === "remaining"
      ? unfinished.filter((title) => !title.hasTrophyGroups).slice(limit)
      : [],
  );
  const contenders = unfinished.filter((title) => !ruledOut.has(title));
  // Fewest left first, so any games left out are the furthest from done.
  const titles = contenders.slice(0, PLATINUM_GAME_LIMIT);

  const checked = await mapWithConcurrency(
    titles,
    PLATINUM_CONCURRENCY,
    async (title) => {
      try {
        const { trophies } = await psn.getAllEarnedTrophies(
          accountId,
          title.npCommunicationId,
          title.npServiceName,
          "default",
        );
        const platinum = trophies.find((t) => t.trophyType === "platinum");
        // Without it, these are not the trophies the platinum takes.
        if (!platinum) return undefined;
        const required = trophies.filter((t) => t !== platinum);
        const left = required
          .filter((trophy) => !trophy.earned)
          .sort((a, b) => earnedRate(a) - earnedRate(b));
        return { title, platinum, required, left };
      } catch (error) {
        // One game PSN will not report on must not hide the others.
        if (!isAccountSpecificError(error)) throw error;
        return undefined;
      }
    },
  );
  const games = checked.filter((game) => game !== undefined);
  type Game = (typeof games)[number];
  const byRemaining = (a: Game, b: Game) => a.left.length - b.left.length;
  const byRarity = (a: Game, b: Game) =>
    earnedRate(b.left[0] ?? b.platinum) - earnedRate(a.left[0] ?? a.platinum);
  games.sort(
    sortBy === "rarity"
      ? (a, b) => byRarity(a, b) || byRemaining(a, b)
      : (a, b) => byRemaining(a, b) || byRarity(a, b),
  );

  const gamesUnavailable = titles.length - games.length;
  return {
    sortBy,
    unfinishedCount: unfinished.length,
    games: await mapWithConcurrency(
      games.slice(0, limit),
      PLATINUM_CONCURRENCY,
      async ({ title, platinum, required, left }) => {
        const { platinum: _, ...trophiesLeftByType } = countByType(left);
        return {
          ...trophyTitleIds(title),
          trophiesLeft: left.length,
          trophiesRequired: required.length,
          trophiesLeftByType,
          platinumEarnedRate: platinum.trophyEarnedRate,
          ...(left.length > 0
            ? { rarestTrophyLeft: await withDefinition(psn, title, left[0]) }
            : {}),
          progress: title.progress,
          lastUpdatedDateTime: title.lastUpdatedDateTime,
        };
      },
    ),
    truncated: unfinished.length - gamesUnavailable > limit,
    gamesChecked: titles.length,
    ...(contenders.length > titles.length
      ? { gamesNotChecked: contenders.length - titles.length }
      : {}),
    ...(gamesUnavailable > 0 ? { gamesUnavailable } : {}),
  };
}

/** An unearned base-game trophy with its name, if PSN will give it. */
async function withDefinition(
  psn: Pick<PsnApi, "getAllTitleTrophies">,
  { npCommunicationId, npServiceName }: TrophyTitle,
  trophy: Trophy,
) {
  let definition: Trophy | undefined;
  try {
    const { trophies } = await psn.getAllTitleTrophies(
      npCommunicationId,
      npServiceName,
      "default",
    );
    definition = trophies.find((t) => t.trophyId === trophy.trophyId);
  } catch (error) {
    // The trophy is still listed, without its name.
    if (!isAccountSpecificError(error)) throw error;
  }
  // Icon urls are left to psn_get_title_trophies to keep this list compact.
  const {
    trophyIconUrl: _,
    earned: __,
    ...merged
  } = { ...definition, ...trophy };
  return merged;
}

export function registerClosestPlatinumsTool(
  server: McpServer,
  psn: PsnApi,
): void {
  server.registerTool(
    "psn_get_closest_platinums",
    {
      title: "Get the platinums a user is closest to",
      annotations: READS_PSN,
      description:
        "List the platinum trophies a user is closest to earning across all " +
        'their games, in one call - for questions like "which platinum am I ' +
        'closest to?" or "which game should I finish?". For each game: how many ' +
        "trophies the platinum still takes, the rarest of them with its name " +
        "and global rarity, and the share of players who earned the platinum. " +
        "Prefer this over ranking psn_get_trophy_titles by progress, which " +
        "counts add-on trophies that a platinum does not need. Covers games " +
        "with at least one trophy earned; unfinishedCount is how many there " +
        "are, whatever limit returns. Sorting by rarity reads up to 200 of " +
        "them, which can take 10 seconds; gamesNotChecked reports any left " +
        "out. " +
        "psn_get_trophy_progress with trophyGroupId default lists everything " +
        "left in one game.",
      inputSchema: z.object({
        user: userParam.default("me"),
        sortBy: z
          .enum(["remaining", "rarity"])
          .default("remaining")
          .describe(
            "remaining: fewest trophies left first. rarity: easiest first, " +
              "judged by the rarest trophy left - the one the fewest players " +
              "have earned.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max games to return."),
      }),
    },
    handle(({ user, ...options }) => getClosestPlatinums(psn, user, options)),
  );
}
