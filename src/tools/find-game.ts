import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import type {
  GameTrophyTitle,
  PurchasedGame,
  TrophyTitle,
} from "../psn/types.js";
import {
  handle,
  READS_PSN,
  timestamp,
  unavailable,
  userParam,
  withoutUndefined,
} from "./common.js";
import { normalizeGameName, purchaseSummary } from "./library.js";

interface GameQuery {
  /** The normalized query, e.g. "spider man 2". */
  words: string;
  tokens: string[];
  /** The query without spaces, so "spiderman" finds "Spider-Man". */
  squashed: string;
}

/**
 * How well a name matches a query; lower is better, undefined is no match.
 * 0: the name is the query. 1: the name contains it as a phrase. 2: the name
 * contains each of its words somewhere.
 */
function matchRank(
  name: string | undefined,
  query: GameQuery,
): number | undefined {
  if (!name) return undefined;
  const words = normalizeGameName(name);
  const squashed = words.replaceAll(" ", "");
  if (squashed === query.squashed) return 0;
  if (` ${words} `.includes(` ${query.words} `)) return 1;
  if (
    query.tokens.every((token) => words.includes(token)) ||
    squashed.includes(query.squashed)
  ) {
    return 2;
  }
  return undefined;
}

/** The best rank among several names for one game; undefined if none match. */
function bestRank(
  names: ReadonlyArray<string | undefined>,
  query: GameQuery,
): number | undefined {
  const ranks = names
    .map((name) => matchRank(name, query))
    .filter((rank) => rank !== undefined);
  return ranks.length > 0 ? Math.min(...ranks) : undefined;
}

/** The ids the trophy tools take for a trophy set, with the user's progress. */
function trophySetSummary(set: TrophyTitle | GameTrophyTitle) {
  return withoutUndefined({
    npCommunicationId: set.npCommunicationId,
    npServiceName: set.npServiceName,
    trophyTitleName: set.trophyTitleName,
    trophyTitlePlatform:
      "trophyTitlePlatform" in set ? set.trophyTitlePlatform : undefined,
    progress: set.progress,
    earnedTrophies: set.earnedTrophies,
    definedTrophies: set.definedTrophies,
    lastUpdatedDateTime: set.lastUpdatedDateTime,
  });
}

export interface FindGamesOptions {
  query: string;
  limit: number;
  /** Also search the authenticated account's purchased library. */
  includePurchased?: boolean;
}

/** A game found by name: play history fields, trophy sets, purchases, or a mix. */
export interface FoundGame {
  name: string;
  localizedName?: string;
  titleId?: string;
  category?: string;
  playDuration?: string;
  playCount?: number;
  firstPlayedDateTime?: string;
  lastPlayedDateTime?: string;
  /** Absent when PSN would not say which trophy sets the game has. */
  trophySets?: ReturnType<typeof trophySetSummary>[];
  /** The game's entries in the purchased library, when that was searched. */
  purchased?: ReturnType<typeof purchaseSummary>[];
}

export interface FindGamesResult {
  query: string;
  games: FoundGame[];
  /** Whether more games matched than `limit` allowed. */
  truncated: boolean;
  /** Entries searched in each list; absent for a list that could not be read. */
  playedGamesChecked?: number;
  trophyTitlesChecked?: number;
  purchasedGamesChecked?: number;
  /** Why a list could not be read, when one could not. */
  playedGamesError?: string;
  trophyTitlesError?: string;
  purchasedGamesError?: string;
}

interface GameMatch {
  rank: number;
  lastActive: number;
  game: FoundGame;
}

/** Best match first, then the most recently played. */
function byRelevance(a: GameMatch, b: GameMatch): number {
  return (
    a.rank - b.rank ||
    b.lastActive - a.lastActive ||
    a.game.name.localeCompare(b.game.name)
  );
}

type FindGamesApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getAllPlayedGames"
  | "getAllTrophyTitles"
  | "getTrophySetsByTitleId"
  | "getAllPurchasedGames"
  | "getOwnAccountId"
>;

/**
 * Finds a user's games by name across their play history and trophy list, so
 * a caller with only a name gets the ids the game-specific tools take.
 *
 * A played game carries its title id and play time, joined to its trophy sets
 * through PSN's own title id lookup. A trophy set no returned played game
 * maps to is listed on its own: a PS3 or Vita game, or one whose play history
 * entry is hidden or named differently. Either list may be private; the other
 * is still searched, and the failure is reported alongside the matches.
 *
 * With `includePurchased`, the authenticated account's purchased library is
 * searched too: a played game gains its library entries, and a game bought
 * and never started is listed with those alone.
 */
export async function findGames(
  psn: FindGamesApi,
  user: string,
  { query, limit, includePurchased = false }: FindGamesOptions,
): Promise<FindGamesResult> {
  const words = normalizeGameName(query);
  if (!words) {
    throw new Error("query must contain at least one letter or digit.");
  }
  const wanted: GameQuery = {
    words,
    tokens: words.split(" "),
    squashed: words.replaceAll(" ", ""),
  };

  const accountId = await psn.resolveAccountId(user);
  if (
    includePurchased &&
    accountId !== "me" &&
    accountId !== (await psn.getOwnAccountId())
  ) {
    throw new Error(
      "includePurchased searches the authenticated account's own purchased " +
        'library, so it only works with user "me".',
    );
  }
  const [played, trophyTitles, purchased] = await Promise.allSettled([
    psn.getAllPlayedGames(accountId),
    psn.getAllTrophyTitles(accountId),
    includePurchased ? psn.getAllPurchasedGames() : [],
  ]);
  if (played.status === "rejected" && trophyTitles.status === "rejected") {
    throw played.reason;
  }
  const playedGames = played.status === "fulfilled" ? played.value : [];
  const trophySets =
    trophyTitles.status === "fulfilled" ? trophyTitles.value : [];
  const purchasedGames =
    purchased.status === "fulfilled" ? purchased.value : [];
  // A game bought in two editions has two library entries under one title id.
  const purchasesByTitleId = new Map<string, PurchasedGame[]>();
  for (const entry of purchasedGames) {
    const entries = purchasesByTitleId.get(entry.titleId) ?? [];
    if (!entries.some((other) => other.productId === entry.productId)) {
      entries.push(entry);
    }
    purchasesByTitleId.set(entry.titleId, entries);
  }

  const playedMatches = playedGames
    .flatMap((game) => {
      // The library may name a game differently, by its edition for one.
      const purchases = purchasesByTitleId.get(game.titleId) ?? [];
      const rank = bestRank(
        [game.name, game.localizedName, ...purchases.map(({ name }) => name)],
        wanted,
      );
      if (rank === undefined) return [];
      const lastActive = timestamp(game.lastPlayedDateTime);
      return [{ rank, lastActive, game }];
    })
    .sort(byRelevance)
    // Each played game returned costs a share of a trophy set lookup.
    .slice(0, limit + 1);
  const morePlayedMatches = playedMatches.length > limit;
  if (morePlayedMatches) playedMatches.pop();

  // With the trophy list unreadable, looking up each game's trophy sets would
  // most likely fail the same way, at a request per game.
  const setsByTitleId =
    trophyTitles.status === "fulfilled"
      ? await psn.getTrophySetsByTitleId(accountId, [
          ...new Set(playedMatches.map(({ game }) => game.titleId)),
        ])
      : new Map<string, GameTrophyTitle[]>();
  // The trophy list reports a set's platform; the title id lookup does not.
  const listedSets = new Map(
    trophySets.map((set) => [set.npCommunicationId, set]),
  );
  const joinedSetIds = new Set<string>();

  const matches = playedMatches.map(({ rank, lastActive, game }): GameMatch => {
    const sets = setsByTitleId
      .get(game.titleId)
      ?.map((set) => listedSets.get(set.npCommunicationId) ?? set);
    for (const set of sets ?? []) joinedSetIds.add(set.npCommunicationId);
    const setNames = (sets ?? []).map((set) => set.trophyTitleName);
    return {
      rank: Math.min(rank, bestRank(setNames, wanted) ?? rank),
      lastActive: Math.max(
        lastActive,
        ...(sets ?? []).map((set) => timestamp(set.lastUpdatedDateTime)),
      ),
      game: withoutUndefined({
        name: game.name,
        localizedName:
          game.localizedName === game.name ? undefined : game.localizedName,
        titleId: game.titleId,
        category: game.category,
        playDuration: game.playDuration,
        playCount: game.playCount,
        firstPlayedDateTime: game.firstPlayedDateTime,
        lastPlayedDateTime: game.lastPlayedDateTime,
        trophySets: sets?.map(trophySetSummary),
        purchased: purchasesByTitleId
          .get(game.titleId)
          ?.map((entry) => purchaseSummary(entry, game.name)),
      }),
    };
  });

  for (const set of trophySets) {
    if (joinedSetIds.has(set.npCommunicationId)) continue;
    const rank = matchRank(set.trophyTitleName, wanted);
    if (rank === undefined) continue;
    matches.push({
      rank,
      lastActive: timestamp(set.lastUpdatedDateTime),
      game: { name: set.trophyTitleName, trophySets: [trophySetSummary(set)] },
    });
  }

  // Bought and never started: the play history has no entry to carry these.
  const playedTitleIds = new Set(playedGames.map((game) => game.titleId));
  for (const [titleId, entries] of purchasesByTitleId) {
    if (playedTitleIds.has(titleId)) continue;
    const rank = bestRank(
      entries.map((entry) => entry.name),
      wanted,
    );
    if (rank === undefined) continue;
    const [{ name }] = entries;
    matches.push({
      rank,
      lastActive: 0,
      game: {
        name,
        titleId,
        purchased: entries.map((entry) => purchaseSummary(entry, name)),
      },
    });
  }

  return {
    query,
    games: matches
      .sort(byRelevance)
      .slice(0, limit)
      .map(({ game }) => game),
    truncated: morePlayedMatches || matches.length > limit,
    ...(played.status === "fulfilled"
      ? { playedGamesChecked: playedGames.length }
      : { playedGamesError: unavailable("Play history", played.reason) }),
    ...(trophyTitles.status === "fulfilled"
      ? { trophyTitlesChecked: trophySets.length }
      : {
          trophyTitlesError: unavailable("Trophy list", trophyTitles.reason),
        }),
    ...(!includePurchased
      ? {}
      : purchased.status === "fulfilled"
        ? { purchasedGamesChecked: purchasedGames.length }
        : {
            purchasedGamesError: unavailable(
              "Purchased library",
              purchased.reason,
            ),
          }),
  };
}

export function registerFindGameTool(server: McpServer, psn: PsnApi): void {
  server.registerTool(
    "psn_find_game",
    {
      title: "Find a game by name",
      annotations: READS_PSN,
      description:
        "Find a game in a user's play history and trophy list by name, in one " +
        "call. Each match carries the ids the game-specific tools take - its " +
        "titleId, and the npCommunicationId and npServiceName of each of its " +
        "trophy sets - along with play time and trophy progress. Prefer this over " +
        "paging through psn_get_played_games or psn_get_trophy_titles to look a " +
        "game up. Matching ignores case, accents, and punctuation, and needs " +
        "every word of the query to appear in the name, so try fewer words if " +
        "nothing matches. Best matches come first, then the most recently played. " +
        "It finds only games the user has played or has trophies in, unless " +
        "includePurchased is set; psn_search_store searches the whole store " +
        "catalog.",
      inputSchema: z.object({
        user: userParam.default("me"),
        query: z
          .string()
          .min(1)
          .describe('Game name, or part of one, e.g. "astro bot".'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max games to return."),
        includePurchased: z
          .boolean()
          .default(false)
          .describe(
            "Also search your purchased library, which finds games you own " +
              "and have never started, and adds each match's store productId. " +
              'Only works for the authenticated account (user "me").',
          ),
      }),
    },
    handle(({ user, ...options }) => findGames(psn, user, options)),
  );
}
