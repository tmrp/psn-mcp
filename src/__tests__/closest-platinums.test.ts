import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type { Trophy, TrophyTitle } from "../psn/types.js";
import { getClosestPlatinums } from "../tools/trophies/closest-platinums.js";
import {
  earnedTrophy,
  trophyDefinition,
  trophyTitle,
} from "./fixtures/trophies.js";

interface PlatinumGame {
  title: TrophyTitle;
  states: Trophy[] | Error;
  definitions?: Trophy[] | Error;
}

/**
 * A game whose base trophies are a platinum plus one bronze per entry of
 * `rates`, the first `earned` of them earned. `addOnTrophies` more, none of
 * them earned, are counted by the trophy list alone.
 */
function platinumGame(
  id: string,
  rates: number[],
  earned: number,
  addOnTrophies = 0,
): PlatinumGame {
  const states = rates.map((rate, i) => ({
    ...earnedTrophy(i + 1, i < earned ? "2026-12-01T10:00:00Z" : undefined),
    trophyEarnedRate: rate.toFixed(1),
  }));
  return {
    title: {
      ...trophyTitle(id, `Game ${id}`, "2026-12-01T10:00:00Z"),
      hasTrophyGroups: addOnTrophies > 0,
      definedTrophies: {
        bronze: rates.length + addOnTrophies,
        silver: 0,
        gold: 0,
        platinum: 1,
      },
      earnedTrophies: { bronze: earned, silver: 0, gold: 0, platinum: 0 },
    },
    states: [
      {
        ...earnedTrophy(0, undefined, "platinum"),
        trophyEarnedRate: "1.5",
      },
      ...states,
    ],
    definitions: rates.map((_, i) =>
      trophyDefinition(i + 1, `${id} trophy ${i + 1}`),
    ),
  };
}

function closestPlatinumsStub(games: PlatinumGame[]) {
  const calls = {
    getAllTrophyTitles: [] as unknown[][],
    getAllEarnedTrophies: [] as unknown[][],
    getAllTitleTrophies: [] as unknown[][],
  };
  const gameFor = (npCommunicationId: unknown) =>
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
    getAllTrophyTitles: async (...args: unknown[]) => {
      calls.getAllTrophyTitles.push(args);
      return games.map((game) => game.title);
    },
    getAllEarnedTrophies: async (...args: unknown[]) => {
      calls.getAllEarnedTrophies.push(args);
      return list(gameFor(args[1]).states);
    },
    getAllTitleTrophies: async (...args: unknown[]) => {
      calls.getAllTitleTrophies.push(args);
      return list(gameFor(args[0]).definitions ?? []);
    },
  } as unknown as Parameters<typeof getClosestPlatinums>[0];
  return { psn, calls };
}

const platinumIds = ({
  games,
}: Awaited<ReturnType<typeof getClosestPlatinums>>) =>
  games.map((game) => game.npCommunicationId);

test("getClosestPlatinums reports what each platinum still takes, with the rarest trophy left named", async () => {
  const { psn, calls } = closestPlatinumsStub([
    platinumGame("FAR", [90, 80, 70, 60], 1),
    platinumGame("NEAR", [90, 12.5, 30], 1),
  ]);

  const result = await getClosestPlatinums(psn, "Some_Player", {
    sortBy: "remaining",
    limit: 1,
  });

  assert.deepEqual(result, {
    sortBy: "remaining",
    unfinishedCount: 2,
    games: [
      {
        trophyTitleName: "Game NEAR",
        trophyTitlePlatform: "PS5",
        npCommunicationId: "NEAR",
        npServiceName: "trophy2",
        trophiesLeft: 2,
        trophiesRequired: 3,
        trophiesLeftByType: { bronze: 2, silver: 0, gold: 0 },
        platinumEarnedRate: "1.5",
        rarestTrophyLeft: {
          trophyId: 2,
          trophyHidden: false,
          trophyType: "bronze",
          trophyName: "NEAR trophy 2",
          trophyDetail: "How to earn NEAR trophy 2.",
          trophyGroupId: "default",
          trophyRare: 2,
          trophyEarnedRate: "12.5",
        },
        progress: 40,
        lastUpdatedDateTime: "2026-12-01T10:00:00Z",
      },
    ],
    truncated: true,
    gamesChecked: 1,
  });
  assert.deepEqual(calls.getAllTrophyTitles, [["42"]]);
  assert.deepEqual(calls.getAllTitleTrophies, [["NEAR", "trophy2", "default"]]);
});

test("getClosestPlatinums counts only the base game, so add-ons do not push a game down", async () => {
  const { psn, calls } = closestPlatinumsStub([
    platinumGame("PLAIN_3", [50, 50, 50, 50], 1),
    platinumGame("PLAIN_4", [50, 50, 50, 50, 50], 1),
    // 31 trophies left by the trophy list, but only one for the platinum.
    platinumGame("ADD_ONS", [50, 50], 1, 30),
  ]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "remaining",
    limit: 2,
  });

  assert.deepEqual(platinumIds(result), ["ADD_ONS", "PLAIN_3"]);
  assert.equal(result.games[0].trophiesLeft, 1);
  assert.ok(
    calls.getAllEarnedTrophies.every(([, , , group]) => group === "default"),
  );
});

test("getClosestPlatinums does not read games without add-ons that cannot make the list", async () => {
  const plain = (left: number) =>
    platinumGame(`PLAIN_${left}`, Array(left + 1).fill(50), 1);
  const { psn, calls } = closestPlatinumsStub([
    plain(5),
    plain(2),
    platinumGame("ADD_ONS", Array(10).fill(50), 1, 5),
    plain(4),
    plain(3),
  ]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "remaining",
    limit: 2,
  });

  assert.deepEqual(platinumIds(result), ["PLAIN_2", "PLAIN_3"]);
  assert.deepEqual(
    calls.getAllEarnedTrophies.map(([, id]) => id),
    ["PLAIN_2", "PLAIN_3", "ADD_ONS"],
  );
  assert.equal(result.gamesChecked, 3);
  assert.equal(result.unfinishedCount, 5);
  assert.equal(
    result.gamesNotChecked,
    undefined,
    "a game known to rank lower is not reported as unchecked",
  );
});

test("getClosestPlatinums sorts by the rarest trophy left across every game, whatever limit is", async () => {
  const { psn, calls } = closestPlatinumsStub([
    platinumGame("ONE_VERY_RARE", [90, 0.4], 1),
    platinumGame("MANY_COMMON", [90, 60, 50, 40, 35], 1),
    // Its rarest trophy is already earned, so it does not count against it.
    platinumGame("RARE_ONE_DONE", [0.1, 20], 1),
    platinumGame("TIED_BUT_LONGER", [90, 20, 20], 1),
  ]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "rarity",
    limit: 3,
  });

  assert.deepEqual(platinumIds(result), [
    "MANY_COMMON",
    "RARE_ONE_DONE",
    "TIED_BUT_LONGER",
  ]);
  assert.deepEqual(
    result.games.map((game) => game.rarestTrophyLeft?.trophyEarnedRate),
    ["35.0", "20.0", "20.0"],
  );
  assert.equal(calls.getAllEarnedTrophies.length, 4);
  assert.equal(calls.getAllTitleTrophies.length, 3);
});

test("getClosestPlatinums breaks a tie in trophies left by the rarest of them", async () => {
  const { psn } = closestPlatinumsStub([
    platinumGame("HARDER", [90, 2], 1),
    platinumGame("EASIER", [90, 45], 1),
  ]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "remaining",
    limit: 10,
  });

  assert.deepEqual(platinumIds(result), ["EASIER", "HARDER"]);
  assert.equal(result.truncated, false);
});

test("getClosestPlatinums leaves out games with no platinum, a platinum earned, or nothing earned", async () => {
  const noPlatinum = platinumGame("NO_PLATINUM", [50, 50], 1);
  noPlatinum.title.definedTrophies.platinum = 0;
  const done = platinumGame("DONE", [50, 50], 2, 10);
  done.title.earnedTrophies.platinum = 1;
  const { psn, calls } = closestPlatinumsStub([
    noPlatinum,
    done,
    platinumGame("NOT_STARTED", [50], 0),
  ]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "rarity",
    limit: 10,
  });

  assert.deepEqual(result, {
    sortBy: "rarity",
    unfinishedCount: 0,
    games: [],
    truncated: false,
    gamesChecked: 0,
  });
  assert.deepEqual(calls.getAllEarnedTrophies, []);
});

test("getClosestPlatinums lists a game with only the platinum itself left", async () => {
  const { psn, calls } = closestPlatinumsStub([
    platinumGame("ALL_BUT_PLATINUM", [50, 50], 2),
  ]);

  const { games } = await getClosestPlatinums(psn, "me", {
    sortBy: "remaining",
    limit: 10,
  });

  assert.equal(games[0].trophiesLeft, 0);
  assert.equal("rarestTrophyLeft" in games[0], false);
  assert.deepEqual(calls.getAllTitleTrophies, []);
});

test("getClosestPlatinums reads at most 200 games, fewest left first, and reports the rest", async () => {
  const { psn, calls } = closestPlatinumsStub(
    // Most left first, so the order they are read in is not the list's.
    Array.from({ length: 203 }, (_, i) =>
      platinumGame(`G${203 - i}`, Array(204 - i).fill(50), 1),
    ),
  );

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "rarity",
    limit: 1,
  });

  assert.equal(result.unfinishedCount, 203);
  assert.equal(result.gamesChecked, 200);
  assert.equal(result.gamesNotChecked, 3);
  assert.deepEqual(platinumIds(result), ["G1"]);
  const read = new Set(calls.getAllEarnedTrophies.map(([, id]) => id));
  assert.equal(read.size, 200);
  assert.deepEqual(
    ["G200", "G201", "G202", "G203"].map((id) => read.has(id)),
    [true, false, false, false],
  );
});

test("getClosestPlatinums counts a game PSN will not report on instead of failing", async () => {
  const hidden = {
    ...platinumGame("HIDDEN", [50, 50], 1),
    states: new PsnApiError("Access denied", 403),
  };
  // No platinum in the base game's list says nothing about what it takes.
  const empty = { ...platinumGame("EMPTY", [50, 50], 1), states: [] };
  const unnamed = {
    ...platinumGame("UNNAMED", [50, 25], 1),
    definitions: new PsnApiError("Resource not found", 404),
  };
  const { psn } = closestPlatinumsStub([hidden, empty, unnamed]);

  const result = await getClosestPlatinums(psn, "me", {
    sortBy: "remaining",
    limit: 10,
  });

  assert.equal(result.unfinishedCount, 3);
  assert.equal(result.gamesChecked, 3);
  assert.equal(result.gamesUnavailable, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(platinumIds(result), ["UNNAMED"]);
  assert.equal(result.games[0].rarestTrophyLeft?.trophyEarnedRate, "25.0");
  assert.equal(result.games[0].rarestTrophyLeft?.trophyName, undefined);
});

test("getClosestPlatinums fails on an error that would fail every game", async () => {
  for (const failure of [
    new PsnApiError("Too many requests", 429),
    new PsnApiError("Unauthorized", 401),
    new Error("fetch failed"),
  ]) {
    const game = platinumGame("GAME", [50, 50], 1);
    for (const broken of [
      { ...game, states: failure },
      { ...game, definitions: failure },
    ]) {
      const { psn } = closestPlatinumsStub([broken]);
      await assert.rejects(
        getClosestPlatinums(psn, "me", { sortBy: "remaining", limit: 10 }),
        (error) => error === failure,
      );
    }
  }
});
