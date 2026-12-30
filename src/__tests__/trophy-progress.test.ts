import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type { GameTrophyTitle, Trophy } from "../psn/types.js";
import { getTrophyProgress } from "../tools/trophies/progress.js";
import { DEFINITIONS, EXAMPLE_SET, STATES } from "./fixtures/trophies.js";

function trophyProgressStub(sets: GameTrophyTitle[] = [EXAMPLE_SET]) {
  const calls: Record<string, unknown[][]> = {
    resolveAccountId: [],
    getGameTrophyTitles: [],
    getTrophyGroups: [],
    getAllTitleTrophies: [],
    getAllEarnedTrophies: [],
  };
  const list = (trophies: Trophy[]) => ({
    trophySetVersion: "01.00",
    hasTrophyGroups: true,
    trophies,
    totalItemCount: trophies.length,
  });
  const psn = {
    resolveAccountId: async (...args: unknown[]) => {
      calls.resolveAccountId.push(args);
      return "42";
    },
    getGameTrophyTitles: async (...args: unknown[]) => {
      calls.getGameTrophyTitles.push(args);
      return { titles: [{ npTitleId: "PPSA00001_00", trophyTitles: sets }] };
    },
    getTrophyGroups: async (...args: unknown[]) => {
      calls.getTrophyGroups.push(args);
      return {
        trophyTitleName: "Example Game",
        trophyTitlePlatform: "PS5",
        trophyGroups: [
          { trophyGroupId: "default", trophyGroupName: "Example Game" },
          { trophyGroupId: "001", trophyGroupName: "The Island" },
        ],
      };
    },
    getAllTitleTrophies: async (...args: unknown[]) => {
      calls.getAllTitleTrophies.push(args);
      return list(DEFINITIONS);
    },
    getAllEarnedTrophies: async (...args: unknown[]) => {
      calls.getAllEarnedTrophies.push(args);
      return list(STATES);
    },
  } as unknown as Parameters<typeof getTrophyProgress>[0];
  return { psn, calls };
}

test("getTrophyProgress merges trophy names with earned state and lists what is left, easiest first", async () => {
  const { psn, calls } = trophyProgressStub();

  const result = await getTrophyProgress(psn, "Some_Player", {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    status: "unearned",
    trophyGroupId: "all",
  });

  assert.deepEqual(calls.resolveAccountId, [["Some_Player"]]);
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
    ["42", "NPWR00001_00", "trophy2", "all"],
  ]);
  assert.deepEqual(result, {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    trophyTitleName: "Example Game",
    trophyTitlePlatform: "PS5",
    earnedCount: 2,
    trophyCount: 5,
    earnedTrophies: { bronze: 2, silver: 0, gold: 0, platinum: 0 },
    definedTrophies: { bronze: 2, silver: 1, gold: 1, platinum: 1 },
    trophyGroups: [
      {
        trophyGroupId: "default",
        trophyGroupName: "Example Game",
        earnedCount: 1,
        trophyCount: 4,
      },
      {
        trophyGroupId: "001",
        trophyGroupName: "The Island",
        earnedCount: 1,
        trophyCount: 1,
      },
    ],
    status: "unearned",
    trophies: [
      {
        trophyId: 2,
        trophyHidden: true,
        trophyType: "gold",
        trophyName: "The End",
        trophyDetail: "Finish the story.",
        trophyGroupId: "default",
        earned: false,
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
        earned: false,
        trophyRare: 1,
        trophyEarnedRate: "8.5",
      },
      {
        trophyId: 0,
        trophyHidden: false,
        trophyType: "platinum",
        trophyName: "All Done",
        trophyDetail: "Earn every other trophy.",
        trophyGroupId: "default",
        earned: false,
        trophyRare: 0,
        trophyEarnedRate: "2.1",
      },
    ],
  });
});

test("getTrophyProgress lists earned trophies newest first, or every trophy in list order", async () => {
  const { psn } = trophyProgressStub();
  const options = {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    trophyGroupId: "all",
  } as const;

  const earned = await getTrophyProgress(psn, "me", {
    ...options,
    status: "earned",
  });
  assert.deepEqual(
    earned.trophies.map((trophy) => [trophy.trophyName, trophy.earnedDateTime]),
    [
      ["Islander", "2026-12-05T09:30:00Z"],
      ["First Steps", "2026-11-02T20:00:00Z"],
    ],
  );

  const all = await getTrophyProgress(psn, "me", { ...options, status: "all" });
  assert.deepEqual(
    all.trophies.map((trophy) => [trophy.trophyId, trophy.earned]),
    [
      [0, false],
      [1, true],
      [2, false],
      [3, false],
      [4, true],
    ],
  );
  // The counts describe the whole set whichever trophies are listed.
  assert.equal(earned.earnedCount, 2);
  assert.equal(all.earnedCount, 2);
});

test("getTrophyProgress finds a game's trophy set from its title id", async () => {
  const { psn, calls } = trophyProgressStub();

  const result = await getTrophyProgress(psn, "me", {
    titleId: "PPSA00001_00",
    status: "unearned",
    trophyGroupId: "default",
  });

  assert.deepEqual(calls.getGameTrophyTitles, [["42", ["PPSA00001_00"]]]);
  assert.deepEqual(calls.getAllTitleTrophies, [
    ["NPWR00001_00", "trophy2", "default"],
  ]);
  assert.deepEqual(calls.getAllEarnedTrophies, [
    ["42", "NPWR00001_00", "trophy2", "default"],
  ]);
  assert.equal(result.npCommunicationId, "NPWR00001_00");
  assert.equal(result.npServiceName, "trophy2");
});

test("getTrophyProgress explains a title id with no trophy set, or with several", async () => {
  const none = trophyProgressStub([]);
  await assert.rejects(
    getTrophyProgress(none.psn, "me", {
      titleId: "PPSA00001_00",
      status: "unearned",
      trophyGroupId: "all",
    }),
    /No trophy set found for title id "PPSA00001_00".*psn_get_trophy_titles/,
  );
  assert.deepEqual(none.calls.getAllTitleTrophies, []);

  const several = trophyProgressStub([
    EXAMPLE_SET,
    {
      npServiceName: "trophy",
      npCommunicationId: "NPWR00002_00",
      trophyTitleName: "Example Game 2",
    },
  ]);
  await assert.rejects(
    getTrophyProgress(several.psn, "me", {
      titleId: "PPSA00001_00",
      status: "unearned",
      trophyGroupId: "all",
    }),
    /has 2 trophy sets.*Example Game \(NPWR00001_00, trophy2\); Example Game 2 \(NPWR00002_00, trophy\)/,
  );
  assert.deepEqual(several.calls.getAllTitleTrophies, []);
});

test("getTrophyProgress rejects a call that names no game before contacting PSN", async () => {
  const { psn, calls } = trophyProgressStub();

  await assert.rejects(
    getTrophyProgress(psn, "Some_Player", {
      status: "unearned",
      trophyGroupId: "all",
    }),
    /Pass a titleId, or an npCommunicationId/,
  );
  await assert.rejects(
    getTrophyProgress(psn, "Some_Player", {
      npCommunicationId: "NPWR00001_00",
      status: "unearned",
      trophyGroupId: "all",
    }),
    /npServiceName is required/,
  );
  assert.deepEqual(calls.resolveAccountId, []);
});

test("getTrophyProgress treats a trophy PSN reports no state for as unearned", async () => {
  const { psn } = trophyProgressStub();
  psn.getAllEarnedTrophies = (async () => ({
    trophySetVersion: "01.00",
    hasTrophyGroups: true,
    trophies: STATES.filter((state) => state.trophyId !== 3),
    totalItemCount: 4,
  })) as typeof psn.getAllEarnedTrophies;

  const result = await getTrophyProgress(psn, "me", {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    status: "unearned",
    trophyGroupId: "all",
  });

  // With no earn rate to rank it by, it goes last.
  assert.deepEqual(
    result.trophies.map((trophy) => trophy.trophyId),
    [2, 0, 3],
  );
  assert.equal(result.trophies[2].earned, false);
});

test("getTrophyProgress explains a game the user has no trophy record in", async () => {
  const { psn } = trophyProgressStub();
  const options = {
    npCommunicationId: "NPWR00001_00",
    npServiceName: "trophy2",
    status: "unearned",
    trophyGroupId: "all",
  } as const;

  psn.getAllEarnedTrophies = async () => {
    throw new PsnApiError("Resource not found", 404);
  };
  await assert.rejects(
    getTrophyProgress(psn, "me", options),
    /no trophy record for this user in "Example Game" \(NPWR00001_00\).*psn_get_title_trophies/,
  );

  // Any other failure, and a trophy set that does not exist, surface as PSN reported them.
  psn.getAllEarnedTrophies = async () => {
    throw new PsnApiError("Forbidden", 403);
  };
  await assert.rejects(getTrophyProgress(psn, "me", options), /Forbidden/);

  psn.getAllEarnedTrophies = async () => {
    throw new PsnApiError("Resource not found", 404);
  };
  psn.getTrophyGroups = async () => {
    throw new PsnApiError("Trophy set not found", 404);
  };
  await assert.rejects(
    getTrophyProgress(psn, "me", options),
    /Trophy set not found/,
  );
});
