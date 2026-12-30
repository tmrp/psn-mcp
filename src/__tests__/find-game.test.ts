import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type {
  GameTrophyTitle,
  PlayedGame,
  PurchasedGame,
  TrophyTitle,
} from "../psn/types.js";
import { findGames } from "../tools/find-game.js";
import { played, purchase } from "./fixtures/games.js";
import { trophyTitle } from "./fixtures/trophies.js";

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
