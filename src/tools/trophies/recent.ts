import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isAccountSpecificError, type PsnApi } from "../../psn/api.js";
import { mapWithConcurrency } from "../../psn/concurrency.js";
import type { Trophy } from "../../psn/types.js";
import { handle, READS_PSN, timestamp, userParam } from "../common.js";
import { countByType, trophyTitleIds } from "./common.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The most games read for one look at recent trophies. Each costs a request
 * for the user's trophies in it, and another for trophy names if any of its
 * trophies are listed.
 */
const RECENT_TROPHY_GAME_LIMIT = 50;
/** Per-game trophy requests in flight at once. */
const RECENT_TROPHY_CONCURRENCY = 6;

export interface RecentTrophiesOptions {
  days: number;
  limit: number;
}

type RecentTrophiesApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getTrophyTitlesUpdatedSince"
  | "getAllEarnedTrophies"
  | "getAllTitleTrophies"
>;

/**
 * The trophies a user earned in the last `days` days across their games,
 * newest first, counted overall and per game.
 *
 * PSN has no such list, so it is put together from the games whose trophies
 * changed in that time: the user's trophies in each, then trophy names for
 * the games the listed trophies are from. The counts cover every trophy
 * earned in the games read, whatever `limit` narrows the list to.
 */
export async function getRecentTrophies(
  psn: RecentTrophiesApi,
  user: string,
  { days, limit }: RecentTrophiesOptions,
  now = Date.now(),
) {
  const since = now - days * DAY_MS;
  const accountId = await psn.resolveAccountId(user);
  const updated = await psn.getTrophyTitlesUpdatedSince(accountId, since);
  // Most recently updated first, so any games left out are the least recent.
  const titles = updated.slice(0, RECENT_TROPHY_GAME_LIMIT);

  const earnedByTitle = await mapWithConcurrency(
    titles,
    RECENT_TROPHY_CONCURRENCY,
    async (title) => {
      try {
        const { trophies } = await psn.getAllEarnedTrophies(
          accountId,
          title.npCommunicationId,
          title.npServiceName,
        );
        return trophies.filter(
          (trophy) =>
            trophy.earned && timestamp(trophy.earnedDateTime) >= since,
        );
      } catch (error) {
        // One game PSN will not report on must not hide the others.
        if (!isAccountSpecificError(error)) throw error;
        return undefined;
      }
    },
  );
  const games = titles.flatMap((title, index) => {
    const earned = earnedByTitle[index];
    return earned?.length ? [{ title, earned }] : [];
  });
  const earned = games
    .flatMap(({ title, earned }) => earned.map((trophy) => ({ title, trophy })))
    .sort(
      (a, b) =>
        timestamp(b.trophy.earnedDateTime) - timestamp(a.trophy.earnedDateTime),
    );
  const listed = earned.slice(0, limit);

  const definitions = new Map(
    await mapWithConcurrency(
      [...new Set(listed.map(({ title }) => title))],
      RECENT_TROPHY_CONCURRENCY,
      async (title) => {
        const byId = new Map<number, Trophy>();
        try {
          const { trophies } = await psn.getAllTitleTrophies(
            title.npCommunicationId,
            title.npServiceName,
          );
          for (const trophy of trophies) byId.set(trophy.trophyId, trophy);
        } catch (error) {
          // Its trophies are still listed, without names.
          if (!isAccountSpecificError(error)) throw error;
        }
        return [title.npCommunicationId, byId] as const;
      },
    ),
  );

  const gamesUnavailable = earnedByTitle.filter(
    (trophies) => trophies === undefined,
  ).length;
  return {
    since: new Date(since).toISOString(),
    earnedCount: earned.length,
    earnedTrophies: countByType(earned.map(({ trophy }) => trophy)),
    games: games.map(({ title, earned }) => ({
      ...trophyTitleIds(title),
      earnedCount: earned.length,
      progress: title.progress,
    })),
    trophies: listed.map(({ title, trophy }) => {
      const definition: Partial<Trophy> =
        definitions.get(title.npCommunicationId)?.get(trophy.trophyId) ?? {};
      // Icon urls are left to psn_get_title_trophies to keep this list compact.
      const {
        trophyIconUrl: _,
        earned: __,
        ...merged
      } = { ...definition, ...trophy };
      return { ...merged, ...trophyTitleIds(title) };
    }),
    truncated: earned.length > limit,
    gamesChecked: titles.length,
    ...(updated.length > titles.length
      ? { gamesNotChecked: updated.length - titles.length }
      : {}),
    ...(gamesUnavailable > 0 ? { gamesUnavailable } : {}),
  };
}

export function registerRecentTrophiesTool(
  server: McpServer,
  psn: PsnApi,
): void {
  server.registerTool(
    "psn_get_recent_trophies",
    {
      title: "Get a user's recently earned trophies",
      annotations: READS_PSN,
      description:
        "List the trophies a user earned in the last few days across all their " +
        "games, newest first, in one call: each trophy's name, description, " +
        "type, and global rarity with when it was earned and in which game, " +
        "plus how many were earned in that time overall, by type, and per " +
        "game. Prefer this over going through psn_get_trophy_titles and " +
        "psn_get_earned_trophies game by game. It reads the 50 most recently " +
        "active games at most; gamesNotChecked reports any it left out, which " +
        "a smaller days value avoids.",
      inputSchema: z.object({
        user: userParam.default("me"),
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .default(7)
          .describe("How many days back to look."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .describe(
            "Max trophies to list. The counts cover every trophy earned in " +
              "that time either way.",
          ),
      }),
    },
    handle(({ user, ...options }) => getRecentTrophies(psn, user, options)),
  );
}
