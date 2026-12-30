import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type { Trophy, TrophyTitle } from "../psn/types.js";
import { getRecentTrophies } from "../tools/trophies/recent.js";
import {
  earnedTrophy,
  trophyDefinition,
  trophyTitle,
} from "./fixtures/trophies.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");

interface RecentGame {
  title: TrophyTitle;
  states: Trophy[] | Error;
  definitions?: Trophy[] | Error;
}

/** An account's trophy titles, newest first, with its trophies in each. */
function recentTrophiesStub(games: RecentGame[]) {
  const calls = {
    getTrophyTitlesUpdatedSince: [] as unknown[][],
    getAllEarnedTrophies: [] as unknown[][],
    getAllTitleTrophies: [] as unknown[][],
  };
  const gameFor = (npCommunicationId: string) =>
    games.find((game) => game.title.npCommunicationId === npCommunicationId)!;
  const list = (trophies: Trophy[] | Error) => {
    if (trophies instanceof Error) throw trophies;
    return {
      trophySetVersion: "01.00",
      hasTrophyGroups: false,
      trophies,
      totalItemCount: trophies.length,
    };
  };
  const psn = {
    resolveAccountId: async () => "42",
    getTrophyTitlesUpdatedSince: async (accountId: string, since: number) => {
      calls.getTrophyTitlesUpdatedSince.push([accountId, since]);
      return games
        .map((game) => game.title)
        .filter((title) => Date.parse(title.lastUpdatedDateTime) >= since);
    },
    getAllEarnedTrophies: async (...args: unknown[]) => {
      calls.getAllEarnedTrophies.push(args);
      return list(gameFor(args[1] as string).states);
    },
    getAllTitleTrophies: async (...args: unknown[]) => {
      calls.getAllTitleTrophies.push(args);
      return list(gameFor(args[0] as string).definitions ?? []);
    },
  } as unknown as Parameters<typeof getRecentTrophies>[0];
  return { psn, calls };
}

const GAME_A: RecentGame = {
  title: trophyTitle("NPWR00001_00", "Game A", "2026-12-20T09:00:00Z"),
  states: [
    earnedTrophy(1, "2026-12-20T09:00:00Z", "gold"),
    earnedTrophy(2, "2026-12-10T09:00:00Z"),
    earnedTrophy(3, undefined),
  ],
  definitions: [
    trophyDefinition(1, "Champion"),
    trophyDefinition(2, "Earlier"),
    trophyDefinition(3, "Not Yet"),
  ],
};
const GAME_B: RecentGame = {
  title: trophyTitle("NPWR00002_00", "Game B", "2026-12-18T20:00:00Z", "PS4"),
  states: [
    earnedTrophy(5, "2026-12-16T08:00:00Z"),
    earnedTrophy(0, "2026-12-18T20:00:00Z", "silver"),
  ],
  definitions: [trophyDefinition(0, "Opening"), trophyDefinition(5, "Detour")],
};
// Outside a seven-day window.
const GAME_C: RecentGame = {
  title: trophyTitle("NPWR00003_00", "Game C", "2026-12-01T10:00:00Z"),
  states: [earnedTrophy(1, "2026-12-01T10:00:00Z")],
  definitions: [trophyDefinition(1, "Long Ago")],
};

test("getRecentTrophies lists the trophies earned in the window across games, newest first", async () => {
  const { psn, calls } = recentTrophiesStub([GAME_A, GAME_B, GAME_C]);

  const result = await getRecentTrophies(
    psn,
    "Some_Player",
    { days: 7, limit: 25 },
    NOW,
  );

  const since = Date.parse("2026-12-14T12:00:00Z");
  assert.deepEqual(calls.getTrophyTitlesUpdatedSince, [["42", since]]);
  assert.deepEqual(calls.getAllEarnedTrophies, [
    ["42", "NPWR00001_00", "trophy2"],
    ["42", "NPWR00002_00", "trophy"],
  ]);
  assert.deepEqual(calls.getAllTitleTrophies, [
    ["NPWR00001_00", "trophy2"],
    ["NPWR00002_00", "trophy"],
  ]);
  const gameA = {
    trophyTitleName: "Game A",
    trophyTitlePlatform: "PS5",
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
  };
  const gameB = {
    trophyTitleName: "Game B",
    trophyTitlePlatform: "PS4",
    npCommunicationId: "NPWR00002_00",
    npServiceName: "trophy",
  };
  assert.deepEqual(result, {
    since: "2026-12-14T12:00:00.000Z",
    earnedCount: 3,
    earnedTrophies: { bronze: 1, silver: 1, gold: 1, platinum: 0 },
    games: [
      { ...gameA, earnedCount: 1, progress: 40 },
      { ...gameB, earnedCount: 2, progress: 40 },
    ],
    trophies: [
      {
        trophyId: 1,
        trophyHidden: false,
        trophyType: "gold",
        trophyName: "Champion",
        trophyDetail: "How to earn Champion.",
        trophyGroupId: "default",
        earnedDateTime: "2026-12-20T09:00:00Z",
        trophyRare: 2,
        trophyEarnedRate: "40.0",
        ...gameA,
      },
      {
        trophyId: 0,
        trophyHidden: false,
        trophyType: "silver",
        trophyName: "Opening",
        trophyDetail: "How to earn Opening.",
        trophyGroupId: "default",
        earnedDateTime: "2026-12-18T20:00:00Z",
        trophyRare: 2,
        trophyEarnedRate: "40.0",
        ...gameB,
      },
      {
        trophyId: 5,
        trophyHidden: false,
        trophyType: "bronze",
        trophyName: "Detour",
        trophyDetail: "How to earn Detour.",
        trophyGroupId: "default",
        earnedDateTime: "2026-12-16T08:00:00Z",
        trophyRare: 2,
        trophyEarnedRate: "40.0",
        ...gameB,
      },
    ],
    truncated: false,
    gamesChecked: 2,
  });
});

test("getRecentTrophies narrows the list with limit, not the counts, and reads names only for listed games", async () => {
  const { psn, calls } = recentTrophiesStub([GAME_A, GAME_B, GAME_C]);

  const result = await getRecentTrophies(psn, "me", { days: 7, limit: 1 }, NOW);

  assert.deepEqual(
    result.trophies.map((trophy) => trophy.trophyName),
    ["Champion"],
  );
  assert.equal(result.truncated, true);
  assert.equal(result.earnedCount, 3);
  assert.equal(result.games.length, 2);
  assert.deepEqual(calls.getAllTitleTrophies, [["NPWR00001_00", "trophy2"]]);
});

test("getRecentTrophies leaves out a game that changed in the window with nothing earned in it", async () => {
  const synced: RecentGame = {
    title: trophyTitle("NPWR00009_00", "Synced", "2026-12-19T10:00:00Z"),
    states: [
      earnedTrophy(1, "2025-01-01T10:00:00Z"),
      earnedTrophy(2, undefined),
    ],
  };
  const { psn, calls } = recentTrophiesStub([GAME_A, synced]);

  const result = await getRecentTrophies(
    psn,
    "me",
    { days: 7, limit: 25 },
    NOW,
  );

  assert.deepEqual(
    result.games.map((game) => game.trophyTitleName),
    ["Game A"],
  );
  assert.equal(result.earnedCount, 1);
  assert.equal(result.gamesChecked, 2);
  assert.deepEqual(calls.getAllTitleTrophies, [["NPWR00001_00", "trophy2"]]);
});

test("getRecentTrophies reports no trophies, without reading any game, when nothing changed", async () => {
  const { psn, calls } = recentTrophiesStub([GAME_C]);

  const result = await getRecentTrophies(
    psn,
    "me",
    { days: 7, limit: 25 },
    NOW,
  );

  assert.deepEqual(result, {
    since: "2026-12-14T12:00:00.000Z",
    earnedCount: 0,
    earnedTrophies: { bronze: 0, silver: 0, gold: 0, platinum: 0 },
    games: [],
    trophies: [],
    truncated: false,
    gamesChecked: 0,
  });
  assert.deepEqual(calls.getAllEarnedTrophies, []);
  assert.deepEqual(calls.getAllTitleTrophies, []);
});

test("getRecentTrophies reads the 50 most recently updated games and reports the rest", async () => {
  const games = Array.from({ length: 53 }, (_, i): RecentGame => {
    const earnedAt = new Date(NOW - (i + 1) * 3_600_000).toISOString();
    return {
      title: trophyTitle(`NPWR${i}`, `Game ${i}`, earnedAt),
      states: [earnedTrophy(1, earnedAt)],
      definitions: [trophyDefinition(1, `Trophy ${i}`)],
    };
  });
  const { psn, calls } = recentTrophiesStub(games);

  const result = await getRecentTrophies(
    psn,
    "me",
    { days: 30, limit: 3 },
    NOW,
  );

  assert.equal(result.gamesChecked, 50);
  assert.equal(result.gamesNotChecked, 3);
  assert.equal(result.earnedCount, 50);
  assert.equal(calls.getAllEarnedTrophies.length, 50);
  assert.equal(
    calls.getAllEarnedTrophies.some(([, id]) => id === "NPWR50"),
    false,
    "the least recently updated games are the ones left out",
  );
  assert.deepEqual(
    result.trophies.map((trophy) => trophy.trophyName),
    ["Trophy 0", "Trophy 1", "Trophy 2"],
  );
  assert.equal(calls.getAllTitleTrophies.length, 3);
});

test("getRecentTrophies counts a game PSN will not report on instead of failing", async () => {
  const hidden: RecentGame = {
    title: trophyTitle("NPWR00007_00", "Hidden", "2026-12-19T10:00:00Z"),
    states: new PsnApiError("Access denied", 403),
  };
  const unnamed: RecentGame = {
    ...GAME_B,
    definitions: new PsnApiError("Resource not found", 404),
  };
  const { psn } = recentTrophiesStub([GAME_A, hidden, unnamed]);

  const result = await getRecentTrophies(
    psn,
    "me",
    { days: 7, limit: 25 },
    NOW,
  );

  assert.equal(result.gamesChecked, 3);
  assert.equal(result.gamesUnavailable, 1);
  assert.equal(result.earnedCount, 3);
  assert.deepEqual(
    result.trophies.map((trophy) => [trophy.trophyId, trophy.trophyName]),
    // Game B's trophies are still listed, without the names PSN withheld.
    [
      [1, "Champion"],
      [0, undefined],
      [5, undefined],
    ],
  );
});

test("getRecentTrophies fails on an error that would fail every game", async () => {
  for (const failure of [
    new PsnApiError("Too many requests", 429),
    new PsnApiError("Unauthorized", 401),
    new Error("fetch failed"),
  ]) {
    const { psn } = recentTrophiesStub([
      GAME_A,
      { ...GAME_B, states: failure },
    ]);
    await assert.rejects(
      getRecentTrophies(psn, "me", { days: 7, limit: 25 }, NOW),
      (error) => error === failure,
    );
  }
});
