import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareTrophies,
  findGames,
  getBacklog,
  getClosestPlatinums,
  getFriendsPresence,
  getMostPlayedGames,
  getRecentTrophies,
  getSharedGames,
  getTrophyProgress,
  getWishlist,
  resolveFriendProfiles,
} from "../tools.js";
import type { PsnApi } from "../psn/api.js";
import { PsnApiError } from "../psn/http.js";
import type {
  BasicPresence,
  GameTrophyTitle,
  PlayedGame,
  ProductRating,
  PurchasedGame,
  Trophy,
  TrophyTitle,
  UserProfile,
  WishlistItem,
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
  purchasedGames = [] as PurchasedGame[] | Error,
  /** What the user reference resolves to, and the signed-in account's id. */
  accountId = "42",
  ownAccountId = "42",
} = {}) {
  const lookups: unknown[][] = [];
  const reads = { purchased: 0 };
  const list = async <T>(value: T[] | Error) => {
    if (value instanceof Error) throw value;
    return value;
  };
  const psn = {
    resolveAccountId: async () => accountId,
    getOwnAccountId: async () => ownAccountId,
    getAllPlayedGames: () => list(playedGames),
    getAllTrophyTitles: () => list(trophyTitles),
    getAllPurchasedGames: () => {
      reads.purchased++;
      return list(purchasedGames);
    },
    getTrophySetsByTitleId: async (accountId: string, ids: string[]) => {
      lookups.push([accountId, ids]);
      return new Map(
        ids.flatMap((id) =>
          id in setsByTitleId ? [[id, setsByTitleId[id]] as const] : [],
        ),
      );
    },
  } as unknown as Parameters<typeof findGames>[0];
  return { psn, lookups, reads };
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

function purchase(
  titleId: string,
  name: string,
  extra: Partial<PurchasedGame> = {},
): PurchasedGame {
  return {
    titleId,
    name,
    platform: titleId.startsWith("PPSA") ? "PS5" : "PS4",
    productId: `EP0001-${titleId}-0000000000000000`,
    entitlementId: `entitlement-${titleId}`,
    membership: "NONE",
    ...extra,
  };
}

test("findGames leaves the purchased library unread unless asked to search it", async () => {
  const { psn, reads } = findGamesStub({
    playedGames: [played("PPSA00001_00", "ASTRO BOT", "2026-12-02T08:00:00Z")],
    purchasedGames: [purchase("PPSA00001_00", "ASTRO BOT")],
  });

  const result = await findGames(psn, "me", { query: "astro", limit: 10 });

  assert.equal(reads.purchased, 0);
  assert.equal("purchasedGamesChecked" in result, false);
  assert.equal("purchased" in result.games[0], false);
});

test("findGames with includePurchased finds a game bought and never started", async () => {
  const { psn, lookups, reads } = findGamesStub({
    playedGames: [played("PPSA00001_00", "ASTRO BOT", "2026-12-02T08:00:00Z")],
    trophyTitles: [ASTRO_BOT_SET],
    purchasedGames: [
      purchase("PPSA00020_00", "FINAL FANTASY VII REBIRTH"),
      purchase("PPSA00001_00", "ASTRO BOT"),
    ],
  });

  const result = await findGames(psn, "me", {
    query: "final fantasy",
    limit: 10,
    includePurchased: true,
  });

  assert.equal(reads.purchased, 1);
  // PSN maps a title id to trophies only once the game has been played.
  assert.deepEqual(lookups, [["42", []]]);
  assert.deepEqual(result, {
    query: "final fantasy",
    games: [
      {
        name: "FINAL FANTASY VII REBIRTH",
        titleId: "PPSA00020_00",
        purchased: [
          {
            productId: "EP0001-PPSA00020_00-0000000000000000",
            platform: "PS5",
            membership: "NONE",
          },
        ],
      },
    ],
    truncated: false,
    playedGamesChecked: 1,
    trophyTitlesChecked: 1,
    purchasedGamesChecked: 2,
  });
});

test("findGames adds a played game's library entries and matches on the names the library gives it", async () => {
  const { psn } = findGamesStub({
    playedGames: [played("PPSA00009_00", "ELDEN RING", "2026-12-10T08:00:00Z")],
    purchasedGames: [
      purchase("PPSA00009_00", "ELDEN RING Deluxe Edition", {
        productId: "EP0001-PPSA00009_00-DELUXE0000000000",
        membership: "PS_PLUS",
      }),
      purchase("PPSA00009_00", "ELDEN RING"),
      // PSN lists the same product twice; it is reported once.
      purchase("PPSA00009_00", "ELDEN RING"),
    ],
  });

  const result = await findGames(psn, "me", {
    query: "deluxe",
    limit: 10,
    includePurchased: true,
  });

  assert.deepEqual(result.games, [
    {
      name: "ELDEN RING",
      titleId: "PPSA00009_00",
      category: "ps5_native_game",
      playDuration: "PT5H",
      playCount: 3,
      firstPlayedDateTime: "2020-01-01T00:00:00Z",
      lastPlayedDateTime: "2026-12-10T08:00:00Z",
      purchased: [
        {
          productId: "EP0001-PPSA00009_00-DELUXE0000000000",
          name: "ELDEN RING Deluxe Edition",
          platform: "PS5",
          membership: "PS_PLUS",
        },
        {
          productId: "EP0001-PPSA00009_00-0000000000000000",
          platform: "PS5",
          membership: "NONE",
        },
      ],
    },
  ]);
  assert.equal(result.purchasedGamesChecked, 3);
});

test("findGames lists a never-started game after played games that match as well", async () => {
  const { psn } = findGamesStub({
    playedGames: [
      played(
        "CUSA00002_00",
        "ASTRO BOT Rescue Mission",
        "2019-05-01T10:00:00Z",
      ),
    ],
    purchasedGames: [
      purchase("PPSA00021_00", "ASTRO BOT Deluxe"),
      purchase("PPSA00001_00", "ASTRO BOT"),
    ],
  });

  const result = await findGames(psn, "me", {
    query: "astro bot",
    limit: 2,
    includePurchased: true,
  });

  assert.deepEqual(
    result.games.map((game) => game.name),
    // The exact name first; then the phrase matches, the played one leading.
    ["ASTRO BOT", "ASTRO BOT Rescue Mission"],
  );
  assert.equal(result.truncated, true);
});

test("findGames searches a purchased library only for the authenticated account", async () => {
  const other = findGamesStub({ accountId: "77", ownAccountId: "42" });
  await assert.rejects(
    findGames(other.psn, "Some_Player", {
      query: "astro",
      limit: 10,
      includePurchased: true,
    }),
    /includePurchased searches the authenticated account's own purchased library/,
  );
  assert.equal(other.reads.purchased, 0);
  assert.deepEqual(other.lookups, [], "nothing is read for a refused search");

  // The signed-in account named by its own id is the same account as "me".
  const own = findGamesStub({
    accountId: "42",
    ownAccountId: "42",
    purchasedGames: [purchase("PPSA00001_00", "ASTRO BOT")],
  });
  const result = await findGames(own.psn, "42", {
    query: "astro",
    limit: 10,
    includePurchased: true,
  });
  assert.equal(result.games.length, 1);
});

test("findGames reports an unreadable purchased library next to the other matches", async () => {
  const { psn } = findGamesStub({
    playedGames: [played("PPSA00001_00", "ASTRO BOT", "2026-12-02T08:00:00Z")],
    purchasedGames: new Error("PSN purchased games query failed: boom"),
  });

  const result = await findGames(psn, "me", {
    query: "astro",
    limit: 10,
    includePurchased: true,
  });

  assert.equal(result.games.length, 1);
  assert.equal("purchasedGamesChecked" in result, false);
  assert.equal(
    result.purchasedGamesError,
    "Purchased library unavailable: PSN purchased games query failed: boom",
  );
});

// ---- Recent trophies ------------------------------------------------------

const NOW = Date.parse("2026-12-21T12:00:00Z");

function earnedTrophy(
  trophyId: number,
  earnedDateTime: string | undefined,
  trophyType: Trophy["trophyType"] = "bronze",
): Trophy {
  return {
    trophyId,
    trophyHidden: false,
    trophyType,
    earned: earnedDateTime !== undefined,
    ...(earnedDateTime ? { earnedDateTime } : {}),
    trophyRare: 2,
    trophyEarnedRate: "40.0",
  };
}

function trophyDefinition(trophyId: number, trophyName: string): Trophy {
  return {
    trophyId,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName,
    trophyDetail: `How to earn ${trophyName}.`,
    trophyIconUrl: `https://example.test/${trophyId}.png`,
    trophyGroupId: "default",
  };
}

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

// ---- Closest platinums ----------------------------------------------------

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

// ---- Trophy comparison ----------------------------------------------------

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

// ---- Wishlist --------------------------------------------------------------

const WISHLIST: WishlistItem[] = [
  {
    __typename: "Product",
    id: "EP0001-PPSA00001_00-0000000000000001",
    name: "Discounted Game",
    platforms: ["PS5"],
    boxArt: { url: "https://img.example/1.png" },
    price: {
      basePrice: "€79,99",
      discountedPrice: "€55,99",
      discountText: "-30%",
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["NONE"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  {
    __typename: "Product",
    id: "EP0002-CUSA00002_00-0000000000000002",
    name: "Full Price Game",
    platforms: ["PS4", "PS5"],
    boxArt: { url: "https://img.example/2.png" },
    price: {
      basePrice: "€29,99",
      discountedPrice: "€29,99",
      discountText: null,
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["NONE"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  {
    __typename: "Product",
    id: "EP0003-PPSA00003_00-0000000000000003",
    name: "Members' Discount Game",
    platforms: ["PS5"],
    boxArt: null,
    price: {
      basePrice: "€14,99",
      discountedPrice: "€7,49",
      discountText: "-50%",
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["PS_PLUS"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  // A game with no product to buy yet, and one the store cannot price.
  { __typename: "Concept", id: "10002684", name: "Unreleased Game" },
  {
    __typename: "Product",
    id: "EP0005-PPSA00005_00-0000000000000005",
    name: "Delisted Game",
    platforms: null,
    price: null,
    localizedStoreDisplayClassification: null,
  },
];

function wishlistStub(items = WISHLIST) {
  return { getWishlist: async () => items } as Parameters<
    typeof getWishlist
  >[0];
}

test("getWishlist returns the wishlist as store items and counts what is on sale", async () => {
  const result = await getWishlist(wishlistStub(), { onSaleOnly: false });

  // Compared as the JSON a client receives, which drops absent fields.
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    totalItemCount: 5,
    onSaleCount: 2,
    items: [
      {
        productId: "EP0001-PPSA00001_00-0000000000000001",
        name: "Discounted Game",
        type: "Full Game",
        platforms: ["PS5"],
        price: {
          basePrice: "€79,99",
          discountedPrice: "€55,99",
          discountText: "-30%",
          isFree: false,
          isTiedToSubscription: false,
        },
        imageUrl: "https://img.example/1.png",
      },
      {
        productId: "EP0002-CUSA00002_00-0000000000000002",
        name: "Full Price Game",
        type: "Full Game",
        platforms: ["PS4", "PS5"],
        price: {
          basePrice: "€29,99",
          discountedPrice: "€29,99",
          isFree: false,
          isTiedToSubscription: false,
        },
        imageUrl: "https://img.example/2.png",
      },
      {
        productId: "EP0003-PPSA00003_00-0000000000000003",
        name: "Members' Discount Game",
        type: "Full Game",
        platforms: ["PS5"],
        price: {
          basePrice: "€14,99",
          discountedPrice: "€7,49",
          discountText: "-50%",
          isFree: false,
          isTiedToSubscription: false,
          serviceBranding: ["PS_PLUS"],
        },
      },
      { conceptId: "10002684", name: "Unreleased Game" },
      {
        productId: "EP0005-PPSA00005_00-0000000000000005",
        name: "Delisted Game",
      },
    ],
  });
  assert.equal(
    "price" in result.items[4],
    false,
    "an unpriced item has no price",
  );
});

test("getWishlist narrows the list to what is on sale, not the counts", async () => {
  const result = await getWishlist(wishlistStub(), { onSaleOnly: true });

  assert.deepEqual(
    result.items.map((item) => item.name),
    ["Discounted Game", "Members' Discount Game"],
  );
  assert.equal(result.totalItemCount, 5);
  assert.equal(result.onSaleCount, 2);
});

test("getWishlist reports an empty wishlist as empty", async () => {
  assert.deepEqual(await getWishlist(wishlistStub([]), { onSaleOnly: true }), {
    totalItemCount: 0,
    onSaleCount: 0,
    items: [],
  });
});

const BACKLOG_DEFAULTS = {
  platform: ["ps4", "ps5"],
  sortBy: "newest",
  limit: 25,
} satisfies Parameters<typeof getBacklog>[1];

/** An account whose store rates the products named in `ratings`. */
function backlogStub({
  library = [] as PurchasedGame[] | Error,
  playedGames = [] as PlayedGame[] | Error,
  trophyTitles = [] as TrophyTitle[] | Error,
  ratings = {} as Record<string, ProductRating | Error>,
} = {}) {
  const rated: string[] = [];
  const list = async <T>(value: T[] | Error) => {
    if (value instanceof Error) throw value;
    return value;
  };
  const psn = {
    getAllPurchasedGames: () => list(library),
    getAllPlayedGames: () => list(playedGames),
    getAllTrophyTitles: () => list(trophyTitles),
    getProductRating: async (productId: string) => {
      rated.push(productId);
      const rating = ratings[productId];
      if (rating instanceof Error) throw rating;
      return rating;
    },
  } as Parameters<typeof getBacklog>[0];
  return { psn, rated };
}

const namesOf = ({ games }: Awaited<ReturnType<typeof getBacklog>>) =>
  games.map(({ name }) => name);

test("getBacklog lists owned games that were never played, in library order, without rating them", async () => {
  const { psn, rated } = backlogStub({
    library: [
      purchase("PPSA00001_00", "New Game", { membership: "PS_PLUS" }),
      purchase("PPSA00002_00", "Played Game"),
      purchase("CUSA00003_00", "Old Game"),
    ],
    playedGames: [
      played("PPSA00002_00", "Played Game", "2026-12-01T00:00:00Z"),
    ],
    trophyTitles: [
      trophyTitle("NPWR00002_00", "Played Game", "2026-12-01T00:00:00Z"),
    ],
  });

  assert.deepEqual(await getBacklog(psn, BACKLOG_DEFAULTS), {
    unplayedCount: 2,
    sortBy: "newest",
    games: [
      {
        name: "New Game",
        copies: [
          {
            titleId: "PPSA00001_00",
            productId: "EP0001-PPSA00001_00-0000000000000000",
            platform: "PS5",
            membership: "PS_PLUS",
          },
        ],
      },
      {
        name: "Old Game",
        copies: [
          {
            titleId: "CUSA00003_00",
            productId: "EP0001-CUSA00003_00-0000000000000000",
            platform: "PS4",
            membership: "NONE",
          },
        ],
      },
    ],
    truncated: false,
    purchasedGamesChecked: 3,
    playedGamesChecked: 1,
    trophyTitlesChecked: 1,
  });
  assert.deepEqual(rated, []);
});

test("getBacklog leaves out a game when another version of it was played", async () => {
  const { psn } = backlogStub({
    library: [
      // Linked by PSN, under another name.
      purchase("PPSA00001_00", "Adventure Remastered"),
      // Not linked, but named as the played game or a linked copy is.
      purchase("PPSA00002_00", "Hotline™ City"),
      purchase("CUSA00003_00", "ADVENTURE REMASTERED"),
      purchase("CUSA00004_00", "Lokale Naam"),
      purchase("CUSA00005_00", "Adventure 2"),
    ],
    playedGames: [
      played("CUSA00001_00", "Adventure", "2026-12-01T00:00:00Z", {
        concept: { id: 1, titleIds: ["CUSA00001_00", "PPSA00001_00"] },
      }),
      played("CUSA00002_00", "Hotline City", "2026-12-01T00:00:00Z"),
      played("CUSA00009_00", "Local Name", "2026-12-01T00:00:00Z", {
        localizedName: "Lokale naam",
      }),
    ],
  });

  assert.deepEqual(namesOf(await getBacklog(psn, BACKLOG_DEFAULTS)), [
    "Adventure 2",
  ]);
});

test("getBacklog leaves out a game the trophy list has and the play history lacks", async () => {
  const library = [
    purchase("CUSA00001_00", "Vita Game"),
    purchase("CUSA00002_00", "Other Game"),
  ];
  const { psn } = backlogStub({
    library,
    trophyTitles: [
      trophyTitle("NPWR00001_00", "Vita Game", "2015-01-01T00:00:00Z", "PS4"),
    ],
  });
  assert.deepEqual(namesOf(await getBacklog(psn, BACKLOG_DEFAULTS)), [
    "Other Game",
  ]);

  // The trophy list only adds to the play history, so losing it is reported.
  const unreadable = backlogStub({
    library,
    trophyTitles: new Error("no trophies today"),
  });
  const result = await getBacklog(unreadable.psn, BACKLOG_DEFAULTS);
  assert.equal(result.unplayedCount, 2);
  assert.equal(
    "trophyTitlesError" in result && result.trophyTitlesError,
    "Trophy list unavailable: no trophies today",
  );
  assert.equal("trophyTitlesChecked" in result, false);
});

test("getBacklog matches trophy sets named after their game, and not merely similar games", async () => {
  const { psn } = backlogStub({
    library: [
      purchase("CUSA00001_00", "Fighter"),
      purchase("CUSA00002_00", "Racer™"),
      purchase("CUSA00003_00", "Shooter"),
      purchase("CUSA00004_00", "The Lost Trophy"),
      purchase("CUSA00005_00", "Fighter 2"),
      purchase("CUSA00006_00", "Trophy Hunter"),
    ],
    trophyTitles: [
      "Fighter Trophies",
      "Racer trophies\n",
      "Shooter Trophy Set",
      "The Lost Trophy",
    ].map((name, i) => trophyTitle(`NPWR${i}`, name, "2020-01-01T00:00:00Z")),
  });

  assert.deepEqual(namesOf(await getBacklog(psn, BACKLOG_DEFAULTS)), [
    "Fighter 2",
    "Trophy Hunter",
  ]);
});

test("getBacklog fails rather than call every game unplayed when the play history is unreadable", async () => {
  const library = [purchase("PPSA00001_00", "Game")];
  await assert.rejects(
    getBacklog(
      backlogStub({ library, playedGames: new Error("history hidden") }).psn,
      BACKLOG_DEFAULTS,
    ),
    /history hidden/,
  );
  await assert.rejects(
    getBacklog(
      backlogStub({ library: new Error("no library") }).psn,
      BACKLOG_DEFAULTS,
    ),
    /no library/,
  );
});

test("getBacklog lists a game's copies together, and separate games in one bundle apart", async () => {
  const bundle = { productId: "EP0001-CUSA00010_00-BUNDLE0000000000" };
  const { psn } = backlogStub({
    library: [
      purchase("PPSA00001_00", "Same Game™", { membership: "PS_PLUS" }),
      purchase("CUSA00010_00", "First in Bundle", bundle),
      purchase("CUSA00011_00", "Second in Bundle", bundle),
      purchase("CUSA00001_00", "SAME GAME"),
      // Names without letters or digits do not make two games one.
      purchase("CUSA00020_00", "???"),
      purchase("CUSA00021_00", "!!!"),
    ],
  });

  const result = await getBacklog(psn, BACKLOG_DEFAULTS);

  assert.deepEqual(namesOf(result), [
    "Same Game™",
    "First in Bundle",
    "Second in Bundle",
    "???",
    "!!!",
  ]);
  assert.deepEqual(result.games[0].copies, [
    {
      titleId: "PPSA00001_00",
      productId: "EP0001-PPSA00001_00-0000000000000000",
      platform: "PS5",
      membership: "PS_PLUS",
    },
    {
      titleId: "CUSA00001_00",
      productId: "EP0001-CUSA00001_00-0000000000000000",
      name: "SAME GAME",
      platform: "PS4",
      membership: "NONE",
    },
  ]);
});

test("getBacklog filters copies by platform and membership after matching what was played", async () => {
  const { psn } = backlogStub({
    library: [
      purchase("PPSA00001_00", "Both", { membership: "PS_PLUS" }),
      purchase("CUSA00001_00", "Both"),
      purchase("PPSA00002_00", "Finished on PS4"),
      purchase("CUSA00002_00", "Finished on PS4"),
      purchase("CUSA00003_00", "PS4 Only", { membership: "PS_PLUS" }),
    ],
    playedGames: [
      played("CUSA00002_00", "Finished on PS4", "2026-12-01T00:00:00Z"),
    ],
  });

  const ps5 = await getBacklog(psn, { ...BACKLOG_DEFAULTS, platform: ["ps5"] });
  assert.deepEqual(namesOf(ps5), ["Both"]);
  assert.deepEqual(
    ps5.games[0].copies.map(({ titleId }) => titleId),
    ["PPSA00001_00"],
  );
  assert.equal(ps5.unplayedCount, 1);

  const plus = await getBacklog(psn, {
    ...BACKLOG_DEFAULTS,
    membership: "PS_PLUS",
  });
  assert.deepEqual(namesOf(plus), ["Both", "PS4 Only"]);

  // Both filters have to hold for the same copy.
  const neither = await getBacklog(psn, {
    ...BACKLOG_DEFAULTS,
    platform: ["ps5"],
    membership: "NONE",
  });
  assert.deepEqual(namesOf(neither), []);
});

test("getBacklog ranks the whole backlog by rating before applying the limit", async () => {
  const product = (titleId: string) => `EP0001-${titleId}-0000000000000000`;
  const { psn, rated } = backlogStub({
    library: [
      purchase("CUSA00001_00", "Unrated New"),
      purchase("CUSA00002_00", "Good"),
      purchase("CUSA00003_00", "Unrated Old"),
      purchase("CUSA00004_00", "Great, Few Ratings"),
      purchase("CUSA00005_00", "Great, Many Ratings"),
    ],
    ratings: {
      [product("CUSA00002_00")]: { averageRating: 4.1, totalRatingsCount: 900 },
      [product("CUSA00004_00")]: { averageRating: 4.8, totalRatingsCount: 10 },
      [product("CUSA00005_00")]: {
        averageRating: 4.8,
        totalRatingsCount: 5000,
        type: "FULL_GAME",
      },
    },
  });

  const all = await getBacklog(psn, { ...BACKLOG_DEFAULTS, sortBy: "rating" });
  assert.deepEqual(namesOf(all), [
    "Great, Many Ratings",
    "Great, Few Ratings",
    "Good",
    "Unrated New",
    "Unrated Old",
  ]);
  assert.equal("ratedCount" in all && all.ratedCount, 3);
  assert.equal("ratingsNotChecked" in all, false);
  assert.equal("ratingsError" in all, false);
  assert.equal("starRating" in all.games[3], false);

  rated.length = 0;
  const top = await getBacklog(psn, {
    ...BACKLOG_DEFAULTS,
    sortBy: "rating",
    limit: 1,
  });
  assert.equal(rated.length, 5);
  assert.equal(top.truncated, true);
  assert.equal(top.unplayedCount, 5);
  assert.deepEqual(top.games, [
    {
      name: "Great, Many Ratings",
      type: "FULL_GAME",
      starRating: { averageRating: 4.8, totalRatingsCount: 5000 },
      copies: [
        {
          titleId: "CUSA00005_00",
          productId: product("CUSA00005_00"),
          platform: "PS4",
          membership: "NONE",
        },
      ],
    },
  ]);
});

test("getBacklog rates a game by another copy when the store has dropped the first, asking once per product", async () => {
  const { psn, rated } = backlogStub({
    library: [
      purchase("PPSA00001_00", "Game", { productId: "DROPPED" }),
      purchase("PPSA00002_00", "Game", { productId: "DROPPED" }),
      purchase("CUSA00001_00", "Game", { productId: "SOLD" }),
      purchase("CUSA00002_00", "Game", { productId: "ALSO SOLD" }),
    ],
    ratings: { SOLD: { averageRating: 4, totalRatingsCount: 1 } },
  });

  const result = await getBacklog(psn, {
    ...BACKLOG_DEFAULTS,
    sortBy: "rating",
  });

  assert.deepEqual(rated, ["DROPPED", "SOLD"]);
  assert.equal(result.games[0].starRating?.averageRating, 4);
});

test("getBacklog keeps the ratings it has when some fail, and stops asking when they keep failing", async () => {
  const library = Array.from({ length: 100 }, (_, i) =>
    purchase(`CUSA${String(i).padStart(5, "0")}_00`, `Game ${i}`, {
      productId: `P${i}`,
    }),
  );
  const rating = { averageRating: 4, totalRatingsCount: 1 };
  const failure = new PsnApiError("PSN is down", 503);

  const once = backlogStub({
    library,
    ratings: {
      ...Object.fromEntries(library.map((g) => [g.productId, rating])),
      P3: failure,
    },
  });
  const partial = await getBacklog(once.psn, {
    ...BACKLOG_DEFAULTS,
    sortBy: "rating",
  });
  assert.equal(once.rated.length, 100);
  assert.equal("ratedCount" in partial && partial.ratedCount, 99);
  assert.equal("ratingsNotChecked" in partial && partial.ratingsNotChecked, 1);
  assert.equal(
    "ratingsError" in partial && partial.ratingsError,
    "Some ratings unavailable: PSN is down",
  );

  const down = backlogStub({
    library,
    ratings: Object.fromEntries(library.map((g) => [g.productId, failure])),
  });
  const none = await getBacklog(down.psn, {
    ...BACKLOG_DEFAULTS,
    sortBy: "rating",
  });
  assert.ok(down.rated.length < 20, `${down.rated.length} requests`);
  assert.equal(none.unplayedCount, 100);
  assert.equal(none.games[0].name, "Game 0");
  assert.equal("ratedCount" in none && none.ratedCount, 0);
  assert.equal("ratingsNotChecked" in none && none.ratingsNotChecked, 100);
});

test("getBacklog rates at most 500 games and reports the rest", async () => {
  const { psn, rated } = backlogStub({
    library: Array.from({ length: 503 }, (_, i) =>
      purchase(`CUSA${String(i).padStart(5, "0")}_00`, `Game ${i}`),
    ),
  });

  const result = await getBacklog(psn, {
    ...BACKLOG_DEFAULTS,
    sortBy: "rating",
  });

  assert.equal(rated.length, 500);
  assert.equal("ratingsNotChecked" in result && result.ratingsNotChecked, 3);
  assert.equal("ratingsError" in result, false);
});
