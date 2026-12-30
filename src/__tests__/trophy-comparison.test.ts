import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type { GameTrophyTitle, Trophy } from "../psn/types.js";
import { compareTrophies } from "../tools/trophies/comparison.js";
import { DEFINITIONS, EXAMPLE_SET, STATES } from "./fixtures/trophies.js";

// The other player has trophies 1, 2 and 3 of the example game; STATES has
// the first player on 1 and 4.
const OTHER_STATES: Trophy[] = STATES.map((state) => {
  const { earnedDateTime: _, ...unearned } = state;
  return [1, 2, 3].includes(state.trophyId)
    ? { ...unearned, earned: true, earnedDateTime: "2026-11-20T18:00:00Z" }
    : { ...unearned, earned: false };
});

/**
 * Two accounts and a game. "me" is account 1 and "Friend" resolves to
 * account 2; `sets` and `states` are keyed by account id, and an account
 * missing from `states` has no trophy record in the game.
 */
function compareStub({
  sets = { "1": [EXAMPLE_SET], "2": [EXAMPLE_SET] } as Record<
    string,
    GameTrophyTitle[]
  >,
  states = { "1": STATES, "2": OTHER_STATES } as Record<string, Trophy[]>,
} = {}) {
  const calls: Record<string, unknown[][]> = {
    getGameTrophyTitles: [],
    getTrophyGroups: [],
    getAllTitleTrophies: [],
    getAllEarnedTrophies: [],
  };
  const idOf = (accountId: string) => (accountId === "me" ? "1" : accountId);
  const list = (trophies: Trophy[]) => ({
    trophySetVersion: "01.00",
    hasTrophyGroups: true,
    trophies,
    totalItemCount: trophies.length,
  });
  const psn = {
    resolveAccountId: async (user: string) =>
      ({ Friend: "2", Me_Online: "1" })[user] ?? user,
    getOwnAccountId: async () => "1",
    getGameTrophyTitles: async (accountId: string, ids: string[]) => {
      calls.getGameTrophyTitles.push([accountId, ids]);
      return {
        titles: [
          { npTitleId: ids[0], trophyTitles: sets[idOf(accountId)] ?? [] },
        ],
      };
    },
    getTrophyGroups: async (...args: unknown[]) => {
      calls.getTrophyGroups.push(args);
      return {
        trophyTitleName: "Example Game",
        trophyTitlePlatform: "PS5",
        trophyGroups: [],
      };
    },
    getAllTitleTrophies: async (...args: unknown[]) => {
      calls.getAllTitleTrophies.push(args);
      return list(DEFINITIONS);
    },
    getAllEarnedTrophies: async (accountId: string, ...rest: unknown[]) => {
      calls.getAllEarnedTrophies.push([accountId, ...rest]);
      const trophies = states[idOf(accountId)];
      if (!trophies) throw new PsnApiError("Resource not found", 404);
      return list(trophies);
    },
  } as unknown as Parameters<typeof compareTrophies>[0];
  return { psn, calls };
}

const EXAMPLE_SET_REFERENCE = {
  npCommunicationId: "NPWR00001_00",
  npServiceName: "trophy2",
  trophyGroupId: "all",
} as const;

test("compareTrophies lists what each user has earned that the other has not, most commonly earned first", async () => {
  const { psn, calls } = compareStub();

  const result = await compareTrophies(
    psn,
    "me",
    "Friend",
    EXAMPLE_SET_REFERENCE,
  );

  assert.deepEqual(
    calls.getGameTrophyTitles,
    [],
    "no lookup when the set is named",
  );
  assert.deepEqual(calls.getTrophyGroups, [["NPWR00001_00", "trophy2"]]);
  assert.deepEqual(calls.getAllTitleTrophies, [
    ["NPWR00001_00", "trophy2", "all"],
  ]);
  assert.deepEqual(calls.getAllEarnedTrophies, [
    ["me", "NPWR00001_00", "trophy2", "all"],
    ["2", "NPWR00001_00", "trophy2", "all"],
  ]);
  assert.deepEqual(result, {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    trophyTitleName: "Example Game",
    trophyTitlePlatform: "PS5",
    trophyCount: 5,
    user: {
      user: "me",
      earnedCount: 2,
      earnedTrophies: { bronze: 2, silver: 0, gold: 0, platinum: 0 },
    },
    otherUser: {
      user: "Friend",
      earnedCount: 3,
      earnedTrophies: { bronze: 1, silver: 1, gold: 1, platinum: 0 },
    },
    earnedByBothCount: 1,
    earnedByNeitherCount: 1,
    earnedOnlyByUser: [
      {
        trophyId: 4,
        trophyHidden: false,
        trophyType: "bronze",
        trophyName: "Islander",
        trophyDetail: "Reach the island.",
        trophyGroupId: "001",
        earnedDateTime: "2026-12-05T09:30:00Z",
        trophyRare: 2,
        trophyEarnedRate: "40.2",
      },
    ],
    earnedOnlyByOtherUser: [
      {
        trophyId: 2,
        trophyHidden: true,
        trophyType: "gold",
        trophyName: "The End",
        trophyDetail: "Finish the story.",
        trophyGroupId: "default",
        earnedDateTime: "2026-11-20T18:00:00Z",
        trophyRare: 2,
        trophyEarnedRate: "34.0",
      },
      {
        trophyId: 3,
        trophyHidden: false,
        trophyType: "silver",
        trophyName: "Collector",
        trophyDetail: "Find every collectible.",
        trophyGroupId: "default",
        earnedDateTime: "2026-11-20T18:00:00Z",
        trophyRare: 1,
        trophyEarnedRate: "8.5",
      },
    ],
  });
});

test("compareTrophies mirrors its lists when the users are swapped", async () => {
  const { psn } = compareStub();

  const result = await compareTrophies(
    psn,
    "Friend",
    "me",
    EXAMPLE_SET_REFERENCE,
  );

  assert.equal(result.user.user, "Friend");
  assert.equal(result.user.earnedCount, 3);
  assert.deepEqual(
    result.earnedOnlyByUser.map((trophy) => trophy.trophyName),
    ["The End", "Collector"],
  );
  assert.deepEqual(
    result.earnedOnlyByOtherUser.map((trophy) => trophy.trophyName),
    ["Islander"],
  );
});

test("compareTrophies passes the trophy group on and finds a title id's trophy set through either user", async () => {
  // PSN maps a title id to its trophy set only for an account that played it.
  const { psn, calls } = compareStub({ sets: { "1": [], "2": [EXAMPLE_SET] } });

  const result = await compareTrophies(psn, "me", "Friend", {
    titleId: "PPSA00001_00",
    trophyGroupId: "default",
  });

  assert.deepEqual(calls.getGameTrophyTitles, [
    ["me", ["PPSA00001_00"]],
    ["2", ["PPSA00001_00"]],
  ]);
  assert.deepEqual(calls.getAllTitleTrophies, [
    ["NPWR00001_00", "trophy2", "default"],
  ]);
  assert.deepEqual(calls.getAllEarnedTrophies, [
    ["me", "NPWR00001_00", "trophy2", "default"],
    ["2", "NPWR00001_00", "trophy2", "default"],
  ]);
  assert.equal(result.npCommunicationId, "NPWR00001_00");
});

test("compareTrophies asks only the first user when their record names the trophy set", async () => {
  const { psn, calls } = compareStub();

  await compareTrophies(psn, "me", "Friend", {
    titleId: "PPSA00001_00",
    trophyGroupId: "all",
  });

  assert.deepEqual(calls.getGameTrophyTitles, [["me", ["PPSA00001_00"]]]);
});

test("compareTrophies reports a title id neither user has a trophy set for", async () => {
  const { psn, calls } = compareStub({ sets: {} });

  await assert.rejects(
    compareTrophies(psn, "me", "Friend", {
      titleId: "PPSA00001_00",
      trophyGroupId: "all",
    }),
    /No trophy set found for title id "PPSA00001_00"/,
  );
  assert.deepEqual(calls.getAllEarnedTrophies, []);
});

test("compareTrophies refuses to compare an account with itself", async () => {
  const { psn, calls } = compareStub();

  for (const [user, otherUser] of [
    ["me", "me"],
    // The signed-in account by its own id or online id.
    ["me", "1"],
    ["Me_Online", "me"],
    // Two references that resolve to one account.
    ["Friend", "2"],
  ]) {
    await assert.rejects(
      compareTrophies(psn, user, otherUser, EXAMPLE_SET_REFERENCE),
      /user and otherUser are the same account/,
      `${user} / ${otherUser}`,
    );
  }
  assert.deepEqual(calls.getAllEarnedTrophies, [], "no trophies are read");
});

test("compareTrophies names the user PSN has no trophy record for", async () => {
  const withoutFriend = compareStub({ states: { "1": STATES } });
  await assert.rejects(
    compareTrophies(withoutFriend.psn, "me", "Friend", EXAMPLE_SET_REFERENCE),
    /^Error: PSN has no trophy record for "Friend" in "Example Game" \(NPWR00001_00\): they have not played this version of the game/,
  );

  const withoutMe = compareStub({ states: { "2": OTHER_STATES } });
  await assert.rejects(
    compareTrophies(withoutMe.psn, "me", "Friend", EXAMPLE_SET_REFERENCE),
    /PSN has no trophy record for "me" in "Example Game"/,
  );
});

test("compareTrophies requires a game before contacting PSN", async () => {
  const psn = {
    resolveAccountId: async () => {
      throw new Error("unexpected PSN call");
    },
  } as unknown as Parameters<typeof compareTrophies>[0];

  await assert.rejects(
    compareTrophies(psn, "me", "Friend", { trophyGroupId: "all" }),
    /Pass a titleId, or an npCommunicationId with its npServiceName/,
  );
  await assert.rejects(
    compareTrophies(psn, "me", "Friend", {
      npCommunicationId: "NPWR00001_00",
      trophyGroupId: "all",
    }),
    /npServiceName is required with npCommunicationId/,
  );
});
