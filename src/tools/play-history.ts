import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isAccountSpecificError, type PsnApi } from "../psn/api.js";
import type { PlayedGame } from "../psn/types.js";
import {
  handle,
  READS_PSN,
  timestamp,
  unavailable,
  userParam,
  withoutUndefined,
} from "./common.js";
import { resolvePlayers } from "./players.js";

/**
 * A play history entry without the bulk PSN sends with it. Its store artwork,
 * given twice, and its name in every language are over 90% of an entry.
 */
function playedGameSummary({ concept, ...game }: PlayedGame) {
  return withoutUndefined({
    titleId: game.titleId,
    name: game.name,
    localizedName:
      game.localizedName === game.name ? undefined : game.localizedName,
    category: game.category,
    service: game.service,
    conceptId: concept?.id,
    genres: concept?.genres,
    imageUrl: game.imageUrl,
    playCount: game.playCount,
    playDuration: game.playDuration,
    firstPlayedDateTime: game.firstPlayedDateTime,
    lastPlayedDateTime: game.lastPlayedDateTime,
  });
}

/** The seconds in a play time such as "PT86H44M15S"; 0 for a missing one. */
function playSeconds({ playDuration }: PlayedGame): number {
  const [, days, hours, minutes, seconds] =
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(
      playDuration ?? "",
    ) ?? [];
  const number = (part: string | undefined) => Number(part ?? 0);
  return (
    ((number(days) * 24 + number(hours)) * 60 + number(minutes)) * 60 +
    number(seconds)
  );
}

/** A play time the way PSN writes one: no days, and no parts that are zero. */
function toPlayDuration(totalSeconds: number): string {
  const total = Math.round(totalSeconds);
  const parts = [
    [Math.floor(total / 3600), "H"],
    [Math.floor(total / 60) % 60, "M"],
    [total % 60, "S"],
  ] as const;
  const written = parts.filter(([n]) => n > 0).map(([n, unit]) => n + unit);
  return `PT${written.join("") || "0S"}`;
}

function totalPlaySeconds(versions: readonly PlayedGame[]) {
  return versions.reduce((sum, v) => sum + playSeconds(v), 0);
}

/** PSN writes every date in one format, in UTC, so they sort as text. */
function lastPlayed(versions: readonly PlayedGame[]) {
  return versions
    .map((v) => v.lastPlayedDateTime)
    .filter((date) => date !== undefined)
    .sort()
    .at(-1);
}

/**
 * One game from its versions in a play history, the longest played first. With
 * several, that one stands for the game, and the play times are for all.
 */
function combinedGameSummary(versions: readonly PlayedGame[]) {
  const longest = playedGameSummary(versions[0]);
  if (versions.length === 1) return longest;

  const reported = <T>(values: Array<T | undefined>) =>
    values.filter((value) => value !== undefined);
  const counts = reported(versions.map((v) => v.playCount));
  const first = reported(versions.map((v) => v.firstPlayedDateTime)).sort();
  return withoutUndefined({
    ...longest,
    playCount: counts.length ? counts.reduce((a, b) => a + b) : undefined,
    playDuration: versions.some((v) => v.playDuration)
      ? toPlayDuration(totalPlaySeconds(versions))
      : undefined,
    firstPlayedDateTime: first[0],
    lastPlayedDateTime: lastPlayed(versions),
    versions: versions.map((v) =>
      withoutUndefined({
        titleId: v.titleId,
        category: v.category,
        playCount: v.playCount,
        playDuration: v.playDuration,
      }),
    ),
  });
}

/** PSN times a game's versions separately, such as its PS4 and PS5 releases. */
function groupPlayedGames(
  entries: readonly PlayedGame[],
  conceptByTitle?: ReadonlyMap<string, number>,
) {
  const games = new Map<number | string, PlayedGame[]>();
  for (const entry of entries) {
    const key =
      entry.concept?.id ?? conceptByTitle?.get(entry.titleId) ?? entry.titleId;
    const versions = games.get(key);
    if (versions) versions.push(entry);
    else games.set(key, [entry]);
  }
  return games;
}

/**
 * The games a user has played the longest. PSN lists a play history only by
 * when each game was last played, so this reads all of it.
 */
export async function getMostPlayedGames(
  psn: Pick<PsnApi, "resolveAccountId" | "getAllPlayedGames">,
  user: string,
  { limit, offset }: { limit: number; offset: number },
) {
  const entries = await psn.getAllPlayedGames(await psn.resolveAccountId(user));
  const games = groupPlayedGames(entries);
  const ranked = [...games.values()]
    .map((versions) => ({
      versions: versions.sort((a, b) => playSeconds(b) - playSeconds(a)),
      seconds: totalPlaySeconds(versions),
    }))
    .sort((a, b) => b.seconds - a.seconds);

  const end = offset + limit;
  return {
    titles: ranked
      .slice(offset, end)
      .map(({ versions }) => combinedGameSummary(versions)),
    ...(end < ranked.length ? { nextOffset: end } : {}),
    totalItemCount: ranked.length,
  };
}

export interface SharedGamesOptions {
  sortBy: "recent" | "combinedPlayTime";
  limit: number;
}

function sharedGamePlayer(versions: readonly PlayedGame[]) {
  // Comparing a partial time with a complete one could give the wrong winner.
  const seconds = versions.every((v) => v.playDuration)
    ? totalPlaySeconds(versions)
    : undefined;
  return {
    seconds,
    player: withoutUndefined({
      playDuration: seconds === undefined ? undefined : toPlayDuration(seconds),
      lastPlayedDateTime: lastPlayed(versions),
      versions: versions.map(({ titleId, category }) => ({
        titleId,
        category,
      })),
    }),
  };
}

/** Games in both players' play histories, once per game across versions. */
export async function getSharedGames(
  psn: Pick<
    PsnApi,
    "resolveAccountId" | "getOwnAccountId" | "getAllPlayedGames"
  >,
  user: string,
  otherUser: string,
  { sortBy, limit }: SharedGamesOptions,
) {
  const { accountId, otherAccountId } = await resolvePlayers(
    psn,
    user,
    otherUser,
  );
  const history = async (id: string, player: string) => {
    try {
      return await psn.getAllPlayedGames(id);
    } catch (error) {
      if (!isAccountSpecificError(error)) throw error;
      throw new Error(unavailable(`Play history for "${player}"`, error));
    }
  };
  // Check the other player first so a private history stops the lookup
  // before we start paging through our own.
  const otherEntries = await history(otherAccountId, otherUser);
  const entries = await history(accountId, user);
  // An exact title id can fill in a concept missing from one history.
  const conceptByTitle = new Map<string, number>();
  for (const { titleId, concept } of [...entries, ...otherEntries]) {
    if (concept?.id !== undefined) conceptByTitle.set(titleId, concept.id);
  }
  const games = groupPlayedGames(entries, conceptByTitle);
  const otherGames = groupPlayedGames(otherEntries, conceptByTitle);
  const shared = [];
  for (const [key, versions] of games) {
    const otherVersions = otherGames.get(key);
    if (!otherVersions) continue;
    const first = sharedGamePlayer(versions);
    const second = sharedGamePlayer(otherVersions);
    const seconds =
      first.seconds !== undefined && second.seconds !== undefined
        ? first.seconds + second.seconds
        : undefined;
    const game = withoutUndefined({
      name: versions[0].name,
      conceptId: typeof key === "number" ? key : undefined,
      combinedPlayDuration:
        seconds === undefined ? undefined : toPlayDuration(seconds),
      user: first.player,
      otherUser: second.player,
    });
    // Both players have played since the earlier date. One recent play
    // alone should not put a game the other player left years ago first.
    const recent = Math.min(
      timestamp(game.user.lastPlayedDateTime),
      timestamp(game.otherUser.lastPlayedDateTime),
    );
    shared.push({ game, recent, seconds });
  }
  shared.sort((a, b) =>
    sortBy === "combinedPlayTime"
      ? (b.seconds ?? -1) - (a.seconds ?? -1) || b.recent - a.recent
      : b.recent - a.recent,
  );
  return {
    user,
    otherUser,
    sortBy,
    sharedCount: shared.length,
    games: shared.slice(0, limit).map(({ game }) => game),
    truncated: shared.length > limit,
  };
}

export function registerPlayHistoryTools(server: McpServer, psn: PsnApi): void {
  server.registerTool(
    "psn_get_played_games",
    {
      title: "Get played games",
      annotations: READS_PSN,
      description:
        "List the PS4/PS5 games a user has played, most recently played first, " +
        "with play counts, first/last played dates, total play duration, and " +
        "genres. For the most-played games, set sortBy to playTime: it ranks " +
        "the whole play history, while the default order would rank only the " +
        "games on one page. Subject to the user's privacy settings.",
      inputSchema: z.object({
        user: userParam.default("me"),
        sortBy: z
          .enum(["recent", "playTime"])
          .default("recent")
          .describe(
            "recent: most recently played first, each version of a game on its " +
              "own. playTime: longest played first, with the play time of a " +
              "game's versions (such as PS4 and PS5) added up and each one " +
              "listed under versions.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("Max games to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, sortBy, limit, offset }) => {
      if (sortBy === "playTime") {
        return getMostPlayedGames(psn, user, { limit, offset });
      }
      const page = await psn.getPlayedGames(
        await psn.resolveAccountId(user),
        limit,
        offset,
      );
      return { ...page, titles: (page.titles ?? []).map(playedGameSummary) };
    }),
  );

  server.registerTool(
    "psn_get_shared_games",
    {
      title: "Get games two players have both played",
      annotations: READS_PSN,
      description:
        "Compare two players' full play histories in one call. Each shared " +
        "game lists each player's play time, platform versions, and last " +
        "play date. PS4 and PS5 versions count as one game when PSN links " +
        "them. Both histories must be visible to you. Shared games do not " +
        "imply current ownership, multiplayer support, or playing together.",
      inputSchema: z.object({
        user: userParam.trim().min(1).default("me"),
        otherUser: userParam.trim().min(1),
        sortBy: z
          .enum(["recent", "combinedPlayTime"])
          .default("recent")
          .describe(
            "recent ranks by the earlier of the players' last play dates, " +
              "newest first. combinedPlayTime ranks by the sum of their " +
              "play times, longest first. Missing values come last.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(25)
          .describe("Max games to return. sharedCount covers all matches."),
      }),
    },
    handle(({ user, otherUser, ...options }) =>
      getSharedGames(psn, user, otherUser, options),
    ),
  );
}
