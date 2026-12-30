import { test } from "node:test";
import assert from "node:assert/strict";
import type { PlayedGame } from "../psn/types.js";
import { getMostPlayedGames, getSharedGames } from "../tools/play-history.js";

// ---- Most-played games ----------------------------------------------------

function mostPlayedStub(games: PlayedGame[]) {
  const accounts: string[] = [];
  const psn = {
    resolveAccountId: async () => "42",
    getAllPlayedGames: async (accountId: string) => {
      accounts.push(accountId);
      return games;
    },
  } as unknown as Parameters<typeof getMostPlayedGames>[0];
  return { psn, accounts };
}

function playedFor(
  titleId: string,
  playDuration: string | undefined,
  rest: Partial<PlayedGame> = {},
): PlayedGame {
  return {
    titleId,
    name: `Game ${titleId}`,
    category: "ps5_native_game",
    ...(playDuration ? { playDuration } : {}),
    ...rest,
  };
}

const titleIds = ({ titles }: Awaited<ReturnType<typeof getMostPlayedGames>>) =>
  titles.map((title) => title.titleId);

test("getMostPlayedGames ranks a whole play history by play time, in every form PSN writes it", async () => {
  const { psn, accounts } = mostPlayedStub([
    playedFor("SECONDS", "PT59S"),
    playedFor("MINUTES", "PT59M59S"),
    playedFor("HOURS_ONLY", "PT100H"),
    playedFor("UNKNOWN", undefined),
    playedFor("HOURS", "PT9H59M59S"),
    playedFor("DAYS", "P5DT1S"),
    playedFor("HOURS_SECONDS", "PT10H5S"),
  ]);

  const result = await getMostPlayedGames(psn, "Some_Player", {
    limit: 50,
    offset: 0,
  });

  assert.deepEqual(accounts, ["42"]);
  assert.deepEqual(titleIds(result), [
    "DAYS",
    "HOURS_ONLY",
    "HOURS_SECONDS",
    "HOURS",
    "MINUTES",
    "SECONDS",
    "UNKNOWN",
  ]);
  assert.equal("playDuration" in result.titles[6], false);
});

test("getMostPlayedGames adds up the versions of a game and lists them", async () => {
  const concept = { id: 7, titleIds: ["PS5", "PS4"], genres: ["ACTION"] };
  const { psn } = mostPlayedStub([
    playedFor("PS5", "PT20H50M", {
      name: "Example",
      concept,
      service: "ps_plus",
      playCount: 4,
      firstPlayedDateTime: "2026-01-01T00:00:00.000000Z",
      lastPlayedDateTime: "2026-06-01T00:00:00.000000Z",
    }),
    playedFor("OTHER", "PT45H", { concept: { id: 8 } }),
    playedFor("PS4", "PT30H15M30S", {
      name: "Example",
      concept,
      category: "ps4_game",
      playCount: 10,
      firstPlayedDateTime: "2020-01-01T00:00:00.000000Z",
      lastPlayedDateTime: "2021-01-01T00:00:00.000000Z",
    }),
  ]);

  const result = await getMostPlayedGames(psn, "me", { limit: 10, offset: 0 });

  assert.deepEqual(result, {
    titles: [
      {
        // The version played the longest stands for the game.
        titleId: "PS4",
        name: "Example",
        category: "ps4_game",
        conceptId: 7,
        genres: ["ACTION"],
        playCount: 14,
        playDuration: "PT51H5M30S",
        firstPlayedDateTime: "2020-01-01T00:00:00.000000Z",
        lastPlayedDateTime: "2026-06-01T00:00:00.000000Z",
        versions: [
          {
            titleId: "PS4",
            category: "ps4_game",
            playCount: 10,
            playDuration: "PT30H15M30S",
          },
          {
            titleId: "PS5",
            category: "ps5_native_game",
            playCount: 4,
            playDuration: "PT20H50M",
          },
        ],
      },
      {
        titleId: "OTHER",
        name: "Game OTHER",
        category: "ps5_native_game",
        conceptId: 8,
        playDuration: "PT45H",
      },
    ],
    totalItemCount: 2,
  });
});

test("getMostPlayedGames keeps games without a concept apart, and says nothing of times it does not know", async () => {
  const concept = { id: 7 };
  const { psn } = mostPlayedStub([
    playedFor("A", "PT1H", { name: "Same" }),
    playedFor("B", "PT2H", { name: "Same" }),
    playedFor("C", undefined, { concept }),
    playedFor("D", undefined, { concept }),
  ]);

  const { titles } = await getMostPlayedGames(psn, "me", {
    limit: 10,
    offset: 0,
  });

  assert.deepEqual(
    titles.map(({ titleId, playDuration }) => [titleId, playDuration]),
    [
      ["B", "PT2H"],
      ["A", "PT1H"],
      ["C", undefined],
    ],
  );
  for (const field of ["playDuration", "playCount", "lastPlayedDateTime"]) {
    assert.equal(field in titles[2], false, field);
  }
});

test("getMostPlayedGames pages through the ranking", async () => {
  const { psn } = mostPlayedStub(
    ["1", "2", "3", "4", "5"].map((hours) =>
      playedFor(`G${hours}`, `PT${hours}H`),
    ),
  );
  const page = (offset: number) =>
    getMostPlayedGames(psn, "me", { limit: 2, offset });

  const [first, second, last, beyond] = await Promise.all(
    [0, 2, 4, 6].map(page),
  );
  assert.deepEqual(titleIds(first), ["G5", "G4"]);
  assert.equal(first.nextOffset, 2);
  assert.equal(first.totalItemCount, 5);
  assert.deepEqual(titleIds(second), ["G3", "G2"]);
  assert.equal(second.nextOffset, 4);
  assert.deepEqual(titleIds(last), ["G1"]);
  assert.equal("nextOffset" in last, false);
  assert.deepEqual(titleIds(beyond), []);
  assert.equal("nextOffset" in beyond, false);
});

// ---- Shared games ---------------------------------------------------------

function sharedGamesStub(mine: PlayedGame[], theirs: PlayedGame[]) {
  return {
    resolveAccountId: async (user: string) => (user === "Friend" ? "2" : user),
    getOwnAccountId: async () => "1",
    getAllPlayedGames: async (id: string) => {
      if (id === "me") return mine;
      if (id === "2") return theirs;
      throw new Error(`Unexpected account ${id}`);
    },
  };
}

const recentShared = { sortBy: "recent", limit: 25 } as const;

test("getSharedGames compares only games both played, adding up each player's versions", async () => {
  const concept = { id: 7 };
  const psn = sharedGamesStub(
    [
      playedFor("PS5", "PT1H50M", {
        name: "Example",
        concept,
        lastPlayedDateTime: "2026-12-01T10:00:00Z",
      }),
      playedFor("PS4", "PT3H15M", {
        name: "Example",
        concept,
        category: "ps4_game",
        lastPlayedDateTime: "2020-01-01T10:00:00Z",
      }),
      playedFor("ONLY_ME", "PT20H"),
    ],
    [
      playedFor("OTHER_REGION", "PT10H", {
        name: "Example Deluxe",
        concept,
        lastPlayedDateTime: "2026-11-02T10:00:00Z",
      }),
      playedFor("ONLY_FRIEND", "PT5H"),
    ],
  );

  assert.deepEqual(await getSharedGames(psn, "me", "Friend", recentShared), {
    user: "me",
    otherUser: "Friend",
    sortBy: "recent",
    sharedCount: 1,
    truncated: false,
    games: [
      {
        name: "Example",
        conceptId: 7,
        combinedPlayDuration: "PT15H5M",
        user: {
          playDuration: "PT5H5M",
          lastPlayedDateTime: "2026-12-01T10:00:00Z",
          versions: [
            { titleId: "PS5", category: "ps5_native_game" },
            { titleId: "PS4", category: "ps4_game" },
          ],
        },
        otherUser: {
          playDuration: "PT10H",
          lastPlayedDateTime: "2026-11-02T10:00:00Z",
          versions: [{ titleId: "OTHER_REGION", category: "ps5_native_game" }],
        },
      },
    ],
  });
});

test("getSharedGames ranks by the earlier of the two last plays, leaving missing dates last", async () => {
  const playedOn = (id: string, day: string) =>
    playedFor(id, "PT1H", { lastPlayedDateTime: `2026-12-${day}T08:00:00Z` });
  const psn = sharedGamesStub(
    [
      playedOn("A", "30"),
      playedOn("B", "29"),
      playedOn("C", "28"),
      playedOn("D", "18"),
    ],
    [
      playedOn("D", "30"),
      playedOn("C", "24"),
      playedOn("B", "01"),
      playedFor("A", "PT1H"),
    ],
  );

  for (const [user, otherUser] of [
    ["me", "Friend"],
    ["Friend", "me"],
  ]) {
    const result = await getSharedGames(psn, user, otherUser, recentShared);
    assert.deepEqual(
      result.games.map((game) => game.name),
      ["Game C", "Game D", "Game B", "Game A"],
    );
  }
});

test("getSharedGames ranks by both players' total time before limiting the list", async () => {
  const psn = sharedGamesStub(
    [
      playedFor("A", "P1D"),
      playedFor("B4", "PT10H", { concept: { id: 8 } }),
      playedFor("B5", "PT30M", { concept: { id: 8 } }),
    ],
    [
      playedFor("A", "PT1H"),
      playedFor("B5", "PT14H31M", { concept: { id: 8 } }),
    ],
  );
  const result = await getSharedGames(psn, "me", "Friend", {
    sortBy: "combinedPlayTime",
    limit: 1,
  });
  assert.equal(result.sharedCount, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.games.length, 1);
  assert.equal(result.games[0].conceptId, 8);
  assert.equal(result.games[0].combinedPlayDuration, "PT25H1M");
});

test("getSharedGames leaves unknown times out of the results and ranks incomplete totals last", async () => {
  const psn = sharedGamesStub(
    [
      playedFor("A", "PT100H"),
      playedFor("B4", "PT2H", { concept: { id: 8 } }),
      playedFor("B5", undefined, { concept: { id: 8 } }),
      playedFor("C", "PT0S"),
    ],
    [
      playedFor("A", undefined),
      playedFor("B5", "PT1H", { concept: { id: 8 } }),
      playedFor("C", "PT0S"),
    ],
  );
  const { games } = await getSharedGames(psn, "me", "Friend", {
    sortBy: "combinedPlayTime",
    limit: 25,
  });
  assert.equal(games[0].combinedPlayDuration, "PT0S");
  assert.equal(games[1].user.playDuration, "PT100H");
  assert.equal("playDuration" in games[1].otherUser, false);
  assert.equal("playDuration" in games[2].user, false);
  for (const game of games.slice(1)) {
    assert.equal("combinedPlayDuration" in game, false);
    assert.equal("lastPlayedDateTime" in game.user, false);
  }
});

test("getSharedGames matches exact title ids when either history lacks a concept, never names alone", async () => {
  const psn = sharedGamesStub(
    [
      playedFor("A", "PT1H"),
      playedFor("B", "PT2H"),
      playedFor("X", "PT3H", { name: "Same" }),
    ],
    [
      playedFor("A", "PT1H"),
      playedFor("B", "PT2H", { concept: { id: 8 } }),
      playedFor("B5", "PT3H", { concept: { id: 8 } }),
      playedFor("Y", "PT4H", { name: "Same" }),
    ],
  );
  for (const [user, otherUser] of [
    ["me", "Friend"],
    ["Friend", "me"],
  ]) {
    const result = await getSharedGames(psn, user, otherUser, recentShared);
    assert.deepEqual(
      result.games.map((game) => [game.conceptId, game.combinedPlayDuration]),
      [
        [undefined, "PT2H"],
        [8, "PT7H"],
      ],
    );
  }
});

test("getSharedGames rejects two references to the same account", async () => {
  const psn = sharedGamesStub([], []);
  for (const [user, otherUser] of [
    ["me", "1"],
    ["2", "Friend"],
  ]) {
    await assert.rejects(
      getSharedGames(psn, user, otherUser, recentShared),
      /same account/,
    );
  }
});
