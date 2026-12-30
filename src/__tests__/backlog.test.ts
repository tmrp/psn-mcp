import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApiError } from "../psn/http.js";
import type {
  PlayedGame,
  ProductRating,
  PurchasedGame,
  TrophyTitle,
} from "../psn/types.js";
import { getBacklog } from "../tools/backlog.js";
import { played, purchase } from "./fixtures/games.js";
import { trophyTitle } from "./fixtures/trophies.js";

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
