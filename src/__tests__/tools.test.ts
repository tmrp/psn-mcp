import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findGames,
  getFriendsPresence,
  getTrophyProgress,
  resolveFriendProfiles,
} from "../tools.js";
import type { PsnApi } from "../psn/api.js";
import { PsnApiError } from "../psn/http.js";
import type {
  BasicPresence,
  GameTrophyTitle,
  PlayedGame,
  Trophy,
  TrophyTitle,
  UserProfile,
} from "../psn/types.js";

function psnStub(
  getProfile: (id: string) => Promise<Partial<UserProfile>>,
): Pick<PsnApi, "getProfile"> {
  return { getProfile: getProfile as PsnApi["getProfile"] };
}

test("resolveFriendProfiles resolves account ids to lightweight profiles, in order", async () => {
  const psn = psnStub(async (id) => ({
    onlineId: `Player_${id}`,
    isPlus: id === "111",
  }));

  const resolved = await resolveFriendProfiles(psn, ["111", "222", "333"]);

  assert.deepEqual(resolved, [
    { accountId: "111", onlineId: "Player_111", isPlus: true },
    { accountId: "222", onlineId: "Player_222", isPlus: false },
    { accountId: "333", onlineId: "Player_333", isPlus: false },
  ]);
});

test("resolveFriendProfiles falls back to a bare account id when a profile can't be fetched", async () => {
  const psn = psnStub(async (id) => {
    if (id === "222") throw new Error("profile is private");
    return { onlineId: `Player_${id}`, isPlus: false };
  });

  const resolved = await resolveFriendProfiles(psn, ["111", "222", "333"]);

  assert.deepEqual(resolved, [
    { accountId: "111", onlineId: "Player_111", isPlus: false },
    { accountId: "222" },
    { accountId: "333", onlineId: "Player_333", isPlus: false },
  ]);
});

const PLAYING: BasicPresence = {
  accountId: "1",
  availability: "availableToPlay",
  primaryPlatformInfo: { onlineStatus: "online", platform: "PS5" },
  gameTitleInfoList: [{ npTitleId: "PPSA00001_00", titleName: "Example Game" }],
};
const OFFLINE: BasicPresence = {
  accountId: "2",
  availability: "unavailable",
  primaryPlatformInfo: {
    onlineStatus: "offline",
    platform: "PS5",
    lastOnlineDate: "2026-12-01T10:00:00.000Z",
  },
};
// Signed in to the PlayStation App only: no console is online.
const ON_APP: BasicPresence = {
  accountId: "3",
  availability: "availableToCommunicate",
  primaryPlatformInfo: { onlineStatus: "offline", platform: "PS5" },
};

/** Friends 1-3 have presence; friend 4's presence is hidden. */
function friendsPresenceStub() {
  const calls = {
    getFriends: [] as unknown[][],
    getPresences: [] as string[][],
    getProfile: [] as string[],
  };
  const psn = {
    getFriends: async (...args: unknown[]) => {
      calls.getFriends.push(args);
      return {
        friends: ["2", "1", "4", "3"],
        totalItemCount: 9,
        nextOffset: 4,
      };
    },
    getPresences: async (ids: readonly string[]) => {
      calls.getPresences.push([...ids]);
      return new Map(
        [PLAYING, OFFLINE, ON_APP].map((p) => [p.accountId!, p] as const),
      );
    },
    getProfile: async (id: string) => {
      calls.getProfile.push(id);
      return { onlineId: `Player_${id}`, isPlus: false };
    },
  } as unknown as Pick<PsnApi, "getFriends" | "getPresences" | "getProfile">;
  return { psn, calls };
}

test("getFriendsPresence returns online friends and resolves profiles only for them", async () => {
  const { psn, calls } = friendsPresenceStub();

  const result = await getFriendsPresence(psn, "me", {
    onlineOnly: true,
    limit: 4,
    offset: 0,
  });

  assert.deepEqual(calls.getFriends, [["me", 4, 0]]);
  assert.deepEqual(calls.getPresences, [["2", "1", "4", "3"]]);
  assert.deepEqual(calls.getProfile.sort(), ["1", "3"]);
  assert.deepEqual(result, {
    totalItemCount: 9,
    nextOffset: 4,
    checkedCount: 4,
    onlineCount: 2,
    presenceUnavailableCount: 1,
    friends: [
      {
        accountId: "1",
        onlineId: "Player_1",
        isPlus: false,
        availability: "availableToPlay",
        primaryPlatformInfo: { onlineStatus: "online", platform: "PS5" },
        gameTitleInfoList: [
          { npTitleId: "PPSA00001_00", titleName: "Example Game" },
        ],
      },
      {
        accountId: "3",
        onlineId: "Player_3",
        isPlus: false,
        availability: "availableToCommunicate",
        primaryPlatformInfo: { onlineStatus: "offline", platform: "PS5" },
      },
    ],
  });
});

test("getFriendsPresence lists every friend, online first, when onlineOnly is off", async () => {
  const { psn, calls } = friendsPresenceStub();

  const result = await getFriendsPresence(psn, "123", {
    onlineOnly: false,
    limit: 4,
    offset: 4,
  });

  assert.deepEqual(calls.getFriends, [["123", 4, 4]]);
  assert.equal(result.onlineCount, 2);
  assert.deepEqual(
    result.friends.map((friend) => friend.accountId),
    ["1", "3", "2", "4"],
  );
  assert.equal(
    result.friends[2].primaryPlatformInfo?.lastOnlineDate,
    "2026-12-01T10:00:00.000Z",
  );
  // A friend whose presence PSN hides still appears, with profile fields only.
  assert.deepEqual(result.friends[3], {
    accountId: "4",
    onlineId: "Player_4",
    isPlus: false,
  });
});

// A base game with a platinum plus one add-on. Trophies 1 and 4 are earned.
const DEFINITIONS: Trophy[] = [
  {
    trophyId: 0,
    trophyHidden: false,
    trophyType: "platinum",
    trophyName: "All Done",
    trophyDetail: "Earn every other trophy.",
    trophyIconUrl: "https://example.test/0.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 1,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName: "First Steps",
    trophyDetail: "Finish the tutorial.",
    trophyIconUrl: "https://example.test/1.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 2,
    trophyHidden: true,
    trophyType: "gold",
    trophyName: "The End",
    trophyDetail: "Finish the story.",
    trophyIconUrl: "https://example.test/2.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 3,
    trophyHidden: false,
    trophyType: "silver",
    trophyName: "Collector",
    trophyDetail: "Find every collectible.",
    trophyIconUrl: "https://example.test/3.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 4,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName: "Islander",
    trophyDetail: "Reach the island.",
    trophyIconUrl: "https://example.test/4.png",
    trophyGroupId: "001",
  },
];
const STATES: Trophy[] = [
  {
    trophyId: 0,
    trophyHidden: false,
    trophyType: "platinum",
    earned: false,
    trophyRare: 0,
    trophyEarnedRate: "2.1",
  },
  {
    trophyId: 1,
    trophyHidden: false,
    trophyType: "bronze",
    earned: true,
    earnedDateTime: "2026-11-02T20:00:00Z",
    trophyRare: 3,
    trophyEarnedRate: "91.4",
  },
  {
    trophyId: 2,
    trophyHidden: true,
    trophyType: "gold",
    earned: false,
    trophyRare: 2,
    trophyEarnedRate: "34.0",
  },
  {
    trophyId: 3,
    trophyHidden: false,
    trophyType: "silver",
    earned: false,
    trophyRare: 1,
    trophyEarnedRate: "8.5",
  },
  {
    trophyId: 4,
    trophyHidden: false,
    trophyType: "bronze",
    earned: true,
    earnedDateTime: "2026-12-05T09:30:00Z",
    trophyRare: 2,
    trophyEarnedRate: "40.2",
  },
];
const EXAMPLE_SET: GameTrophyTitle = {
  npServiceName: "trophy2",
  npCommunicationId: "NPWR00001_00",
  trophyTitleName: "Example Game",
};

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

function played(
  titleId: string,
  name: string,
  lastPlayedDateTime: string,
  extra: Partial<PlayedGame> = {},
): PlayedGame {
  return {
    titleId,
    name,
    localizedName: name,
    imageUrl: `https://example.test/${titleId}.png`,
    category: titleId.startsWith("PPSA") ? "ps5_native_game" : "ps4_game",
    playCount: 3,
    firstPlayedDateTime: "2020-01-01T00:00:00Z",
    lastPlayedDateTime,
    playDuration: "PT5H",
    ...extra,
  };
}

function trophyTitle(
  npCommunicationId: string,
  trophyTitleName: string,
  lastUpdatedDateTime: string,
  trophyTitlePlatform = "PS5",
): TrophyTitle {
  return {
    npServiceName: trophyTitlePlatform === "PS5" ? "trophy2" : "trophy",
    npCommunicationId,
    trophyTitleName,
    trophyTitleIconUrl: `https://example.test/${npCommunicationId}.png`,
    trophyTitlePlatform,
    hasTrophyGroups: false,
    definedTrophies: { bronze: 10, silver: 5, gold: 2, platinum: 1 },
    progress: 40,
    earnedTrophies: { bronze: 6, silver: 1, gold: 0, platinum: 0 },
    lastUpdatedDateTime,
  };
}

/** What `findGames` reports for a trophy set built by `trophyTitle`. */
function setSummary(title: TrophyTitle) {
  const { trophyTitleIconUrl: _, hasTrophyGroups: __, ...summary } = title;
  return summary;
}

/**
 * A PSN account with a play history, a trophy list, and a map from game title
 * ids to the trophy sets PSN's title id lookup reports for them.
 */
function findGamesStub({
  playedGames = [] as PlayedGame[] | Error,
  trophyTitles = [] as TrophyTitle[] | Error,
  setsByTitleId = {} as Record<string, GameTrophyTitle[]>,
} = {}) {
  const lookups: unknown[][] = [];
  const list = async <T>(value: T[] | Error) => {
    if (value instanceof Error) throw value;
    return value;
  };
  const psn = {
    resolveAccountId: async () => "42",
    getAllPlayedGames: () => list(playedGames),
    getAllTrophyTitles: () => list(trophyTitles),
    getTrophySetsByTitleId: async (accountId: string, ids: string[]) => {
      lookups.push([accountId, ids]);
      return new Map(
        ids.flatMap((id) =>
          id in setsByTitleId ? [[id, setsByTitleId[id]] as const] : [],
        ),
      );
    },
  } as unknown as Parameters<typeof findGames>[0];
  return { psn, lookups };
}

const ASTRO_BOT_SET = trophyTitle(
  "NPWR00001_00",
  "ASTRO BOT",
  "2026-12-01T10:00:00Z",
);
const RESCUE_MISSION_SET = trophyTitle(
  "NPWR00002_00",
  "ASTRO BOT Rescue Mission",
  "2019-05-01T10:00:00Z",
  "PS4",
);
const PLAYROOM_SET = trophyTitle(
  "NPWR00003_00",
  "ASTRO's PLAYROOM",
  "2021-02-01T10:00:00Z",
);

test("findGames finds a game by name and joins its play time to its trophy set", async () => {
  const { psn, lookups } = findGamesStub({
    playedGames: [
      played("PPSA00003_00", "ASTRO's PLAYROOM", "2021-02-01T10:00:00Z"),
      played("PPSA00001_00", "ASTRO BOT", "2026-12-02T08:00:00Z"),
      played("PPSA00009_00", "ELDEN RING", "2026-12-10T08:00:00Z"),
    ],
    trophyTitles: [ASTRO_BOT_SET, PLAYROOM_SET, RESCUE_MISSION_SET],
    setsByTitleId: {
      // The title id lookup reports no platform; the trophy list supplies it.
      PPSA00001_00: [
        {
          npServiceName: "trophy2",
          npCommunicationId: "NPWR00001_00",
          trophyTitleName: "ASTRO BOT",
        },
      ],
    },
  });

  const result = await findGames(psn, "Some_Player", {
    query: "Astro Bot",
    limit: 10,
  });

  assert.deepEqual(lookups, [["42", ["PPSA00001_00"]]]);
  assert.deepEqual(result, {
    query: "Astro Bot",
    games: [
      {
        name: "ASTRO BOT",
        titleId: "PPSA00001_00",
        category: "ps5_native_game",
        playDuration: "PT5H",
        playCount: 3,
        firstPlayedDateTime: "2020-01-01T00:00:00Z",
        lastPlayedDateTime: "2026-12-02T08:00:00Z",
        trophySets: [setSummary(ASTRO_BOT_SET)],
      },
      // A trophy set no played game maps to: a PS4 game with no play history.
      {
        name: "ASTRO BOT Rescue Mission",
        trophySets: [setSummary(RESCUE_MISSION_SET)],
      },
    ],
    truncated: false,
    playedGamesChecked: 3,
    trophyTitlesChecked: 3,
  });
});

test("findGames ignores case, accents, punctuation, and trademark signs", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played("PPSA00001_00", "Marvel’s Spider-Man™ 2", "2026-01-01T00:00:00Z"),
      played("PPSA00002_00", "God of War Ragnarök", "2026-01-01T00:00:00Z"),
      played(
        "PPSA00003_00",
        "Ratchet & Clank: Rift Apart",
        "2026-01-01T00:00:00Z",
      ),
      played(
        "PPSA00004_00",
        "ＦＩＮＡＬ ＦＡＮＴＡＳＹ XVI",
        "2026-01-01T00:00:00Z",
      ),
      played("CUSA00005_00", "The Last of Us™ Part II", "2026-01-01T00:00:00Z"),
    ],
  });
  const found = async (query: string) =>
    (await findGames(psn, "me", { query, limit: 10 })).games.map(
      (game) => game.titleId,
    );

  assert.deepEqual(await found("spiderman 2"), ["PPSA00001_00"]);
  assert.deepEqual(await found("marvel's SPIDER-MAN"), ["PPSA00001_00"]);
  assert.deepEqual(await found("ragnarok"), ["PPSA00002_00"]);
  assert.deepEqual(await found("ratchet and clank"), ["PPSA00003_00"]);
  assert.deepEqual(await found("rift apart ratchet"), ["PPSA00003_00"]);
  assert.deepEqual(await found("final fantasy"), ["PPSA00004_00"]);
  // "™" must not read as the letters "TM".
  assert.deepEqual(await found("last of us part"), ["CUSA00005_00"]);
  assert.deepEqual(await found("ustm"), []);
  assert.deepEqual(await found("zelda"), []);
});

test("findGames matches a localized name and reports it when it differs", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "Ryu ga Gotoku 7", "2026-01-01T00:00:00Z", {
        localizedName: "Yakuza: Like a Dragon",
      }),
    ],
  });

  const result = await findGames(psn, "me", { query: "yakuza", limit: 10 });

  assert.equal(result.games[0].name, "Ryu ga Gotoku 7");
  assert.equal(result.games[0].localizedName, "Yakuza: Like a Dragon");
});

test("findGames lists an exact name first, then phrases, then scattered words, newest first", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "War of the Gods", "2026-12-20T00:00:00Z"),
      played(
        "CUSA00002_00",
        "God of War III Remastered",
        "2018-01-01T00:00:00Z",
      ),
      played("CUSA00003_00", "God of War", "2019-01-01T00:00:00Z"),
      played("PPSA00004_00", "God of War Ragnarök", "2023-01-01T00:00:00Z"),
    ],
  });

  const result = await findGames(psn, "me", { query: "god of war", limit: 10 });

  assert.deepEqual(
    result.games.map((game) => game.name),
    [
      "God of War",
      "God of War Ragnarök",
      "God of War III Remastered",
      "War of the Gods",
    ],
  );
});

test("findGames returns the best matches up to the limit and says when there are more", async () => {
  const { psn, lookups } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "LEGO Batman", "2015-01-01T00:00:00Z"),
      played("CUSA00002_00", "LEGO Star Wars", "2024-01-01T00:00:00Z"),
      played("CUSA00003_00", "LEGO Marvel", "2020-01-01T00:00:00Z"),
    ],
  });

  const limited = await findGames(psn, "me", { query: "lego", limit: 2 });

  assert.deepEqual(
    limited.games.map((game) => game.name),
    ["LEGO Star Wars", "LEGO Marvel"],
  );
  assert.equal(limited.truncated, true);
  // Trophy sets are looked up only for the games returned.
  assert.deepEqual(lookups, [["42", ["CUSA00002_00", "CUSA00003_00"]]]);

  const all = await findGames(psn, "me", { query: "lego", limit: 3 });
  assert.equal(all.games.length, 3);
  assert.equal(all.truncated, false);
});

test("findGames counts trophy-only matches toward the limit", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "LEGO Batman", "2015-01-01T00:00:00Z"),
    ],
    trophyTitles: [
      trophyTitle(
        "NPWR00007_00",
        "LEGO Star Wars",
        "2012-01-01T00:00:00Z",
        "PS3",
      ),
    ],
  });

  const result = await findGames(psn, "me", { query: "lego", limit: 1 });

  assert.deepEqual(
    result.games.map((game) => game.name),
    ["LEGO Batman"],
  );
  assert.equal(result.truncated, true);
});

test("findGames lists a game with several trophy sets once, and a set under each game that has it", async () => {
  const collectionSets = [
    trophyTitle(
      "NPWR00010_00",
      "Example Collection: Part One",
      "2024-03-01T00:00:00Z",
      "PS4",
    ),
    trophyTitle(
      "NPWR00011_00",
      "Example Collection: Part Two",
      "2025-06-01T00:00:00Z",
      "PS4",
    ),
  ];
  const { psn } = findGamesStub({
    playedGames: [
      played("CUSA00010_00", "Example Collection", "2024-01-01T00:00:00Z"),
      played("PPSA00010_00", "Example Collection", "2023-01-01T00:00:00Z"),
    ],
    trophyTitles: collectionSets,
    setsByTitleId: {
      CUSA00010_00: collectionSets,
      PPSA00010_00: [collectionSets[0]],
    },
  });

  const result = await findGames(psn, "me", {
    query: "example collection",
    limit: 10,
  });

  assert.deepEqual(
    result.games.map((game) => [
      game.titleId,
      game.trophySets?.map((set) => set.npCommunicationId),
    ]),
    [
      // Its newest trophy activity places the PS4 collection first.
      ["CUSA00010_00", ["NPWR00010_00", "NPWR00011_00"]],
      ["PPSA00010_00", ["NPWR00010_00"]],
    ],
  );
});

test("findGames distinguishes a game with no trophies from one PSN reports no sets for", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "Example Demo", "2026-02-01T00:00:00Z"),
      played("CUSA00002_00", "Example Game", "2026-01-01T00:00:00Z"),
    ],
    setsByTitleId: { CUSA00001_00: [] },
  });

  const result = await findGames(psn, "me", { query: "example", limit: 10 });

  assert.deepEqual(result.games[0].trophySets, []);
  assert.equal("trophySets" in result.games[1], false);
});

test("findGames reports nothing found without failing", async () => {
  const { psn, lookups } = findGamesStub({
    playedGames: [
      played("CUSA00001_00", "Example Game", "2026-01-01T00:00:00Z"),
    ],
    trophyTitles: [ASTRO_BOT_SET],
  });

  const result = await findGames(psn, "me", { query: "zelda", limit: 10 });

  assert.deepEqual(result, {
    query: "zelda",
    games: [],
    truncated: false,
    playedGamesChecked: 1,
    trophyTitlesChecked: 1,
  });
  assert.deepEqual(lookups, [["42", []]]);
});

test("findGames searches the list it can read when the other is unavailable", async () => {
  const privateList = new PsnApiError("HTTP 403: Access denied", 403);

  const noHistory = await findGames(
    findGamesStub({ playedGames: privateList, trophyTitles: [ASTRO_BOT_SET] })
      .psn,
    "Some_Player",
    { query: "astro", limit: 10 },
  );
  assert.deepEqual(noHistory, {
    query: "astro",
    games: [{ name: "ASTRO BOT", trophySets: [setSummary(ASTRO_BOT_SET)] }],
    truncated: false,
    playedGamesError: "Play history unavailable: HTTP 403: Access denied",
    trophyTitlesChecked: 1,
  });

  const hiddenTrophies = findGamesStub({
    playedGames: [played("PPSA00001_00", "ASTRO BOT", "2026-12-02T08:00:00Z")],
    trophyTitles: privateList,
    setsByTitleId: { PPSA00001_00: [ASTRO_BOT_SET] },
  });
  const noTrophies = await findGames(hiddenTrophies.psn, "Some_Player", {
    query: "astro",
    limit: 10,
  });
  assert.deepEqual(
    noTrophies.games.map((game) => game.titleId),
    ["PPSA00001_00"],
  );
  // No trophy set lookups are spent on a trophy list that cannot be read.
  assert.deepEqual(hiddenTrophies.lookups, []);
  assert.equal("trophySets" in noTrophies.games[0], false);
  assert.equal(noTrophies.playedGamesChecked, 1);
  assert.equal(
    noTrophies.trophyTitlesError,
    "Trophy list unavailable: HTTP 403: Access denied",
  );
});

test("findGames fails when neither list can be read", async () => {
  const { psn } = findGamesStub({
    playedGames: new PsnApiError("HTTP 401: expired", 401),
    trophyTitles: new PsnApiError("HTTP 401: expired", 401),
  });

  await assert.rejects(findGames(psn, "me", { query: "astro", limit: 10 }), {
    status: 401,
  });
});

test("findGames rejects a query with no letters or digits before contacting PSN", async () => {
  const psn = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error("unexpected PSN call");
      },
    },
  ) as Parameters<typeof findGames>[0];

  for (const query of ["", "   ", "™", "?!"]) {
    await assert.rejects(
      findGames(psn, "me", { query, limit: 10 }),
      /at least one letter or digit/,
    );
  }
});
