import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApi } from "../psn/api.js";
import { PsnApiError, type PsnHttpClient } from "../psn/http.js";

function apiWithStub(
  handler: (path: string, options?: unknown) => unknown,
  /** The account id the access token carries, if it carries one. */
  ownAccountId?: string,
): PsnApi {
  const http = {
    request: async (path: string, options?: unknown) => handler(path, options),
    ownAccountId: async () => ownAccountId,
  };
  return new PsnApi(http as unknown as PsnHttpClient);
}

const noNetwork = apiWithStub(() => {
  throw new Error("unexpected network call");
});

test('resolveAccountId passes "me" through without a lookup', async () => {
  assert.equal(await noNetwork.resolveAccountId("me"), "me");
});

test("resolveAccountId passes numeric account ids through", async () => {
  assert.equal(
    await noNetwork.resolveAccountId(" 1234567890123456789 "),
    "1234567890123456789",
  );
});

test("resolveAccountId resolves an online id via search, case-insensitively", async () => {
  const api = apiWithStub(() => ({
    domainResponses: [
      {
        totalResultCount: 2,
        results: [
          {
            id: "a",
            socialMetadata: { accountId: "111", onlineId: "OtherPlayer" },
          },
          {
            id: "b",
            socialMetadata: { accountId: "222", onlineId: "Some_Player" },
          },
        ],
      },
    ],
  }));
  assert.equal(await api.resolveAccountId("some_player"), "222");
});

test("resolveAccountId fails clearly when no exact match exists", async () => {
  const api = apiWithStub(() => ({
    domainResponses: [{ totalResultCount: 0, results: [] }],
  }));
  await assert.rejects(
    api.resolveAccountId("nobody-here"),
    /No PSN user found/,
  );
});

const NO_SEARCH_RESULTS = {
  domainResponses: [{ totalResultCount: 0, results: [] }],
};

test("resolveAccountId resolves the authenticated account's own online id, which search leaves out", async () => {
  const paths: string[] = [];
  const api = apiWithStub((path) => {
    paths.push(path);
    if (path === "/search/v1/universalSearch") return NO_SEARCH_RESULTS;
    return { onlineId: "Some_Player" };
  }, "999");

  assert.equal(await api.resolveAccountId("some_player"), "999");
  assert.deepEqual(paths, [
    "/search/v1/universalSearch",
    "/userProfile/v1/internal/users/999/profiles",
  ]);
  await assert.rejects(
    api.resolveAccountId("someone_else"),
    /No PSN user found with online id "someone_else"/,
  );
});

test("resolveAccountId still reports no user when the own-account check cannot run", async () => {
  const api = apiWithStub((path) => {
    if (path === "/search/v1/universalSearch") return NO_SEARCH_RESULTS;
    throw new PsnApiError("HTTP 503", 503);
  });

  await assert.rejects(
    api.resolveAccountId("some_player"),
    /No PSN user found with online id "some_player"/,
  );
});

test('getProfile looks "me" up by the account id in the access token', async () => {
  const paths: string[] = [];
  const api = apiWithStub((path) => {
    paths.push(path);
    return { onlineId: "Some_Player" };
  }, "999");

  assert.deepEqual(await api.getProfile("me"), { onlineId: "Some_Player" });
  await api.getProfile("123");
  assert.deepEqual(paths, [
    "/userProfile/v1/internal/users/999/profiles",
    "/userProfile/v1/internal/users/123/profiles",
  ]);
});

test("getOwnAccountId falls back to the trophy summary when the token carries no account id", async () => {
  const paths: string[] = [];
  const api = apiWithStub((path) => {
    paths.push(path);
    return path.endsWith("/trophySummary")
      ? { accountId: "999", trophyLevel: 1 }
      : { onlineId: "Some_Player" };
  });

  assert.equal(await api.getOwnAccountId(), "999");
  await api.getProfile("me");
  assert.deepEqual(paths, [
    "/trophy/v1/users/me/trophySummary",
    "/trophy/v1/users/me/trophySummary",
    "/userProfile/v1/internal/users/999/profiles",
  ]);

  const unknown = apiWithStub(() => ({}));
  await assert.rejects(
    unknown.getOwnAccountId(),
    /did not report the authenticated account's id/,
  );
});

test("getTitleTrophies targets the right endpoint and query", async () => {
  const calls: Array<{ path: string; options?: unknown }> = [];
  const api = apiWithStub((path, options) => {
    calls.push({ path, options });
    return {
      trophies: [],
      totalItemCount: 0,
      trophySetVersion: "1.0",
      hasTrophyGroups: false,
    };
  });
  await api.getTitleTrophies("NPWR20188_00", "trophy2");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].path,
    "/trophy/v1/npCommunicationIds/NPWR20188_00/trophyGroups/all/trophies",
  );
  assert.deepEqual((calls[0].options as { query: object }).query, {
    npServiceName: "trophy2",
    limit: 200,
    offset: 0,
  });
});

const BULK_PRESENCE_PATH = "/userProfile/v1/internal/users/basicPresences";

function requestedIds(options: unknown): string[] {
  return String(
    (options as { query: { accountIds: string } }).query.accountIds,
  ).split(",");
}

function singlePresenceId(path: string): string {
  return path.split("/").at(-2)!;
}

test("getPresences fetches accounts in bulk batches, keyed by account id", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => String(1000 + i));
  const batchSizes: number[] = [];
  const api = apiWithStub((path, options) => {
    assert.equal(path, BULK_PRESENCE_PATH);
    assert.equal(
      (options as { query: { type: string } }).query.type,
      "primary",
    );
    const batch = requestedIds(options);
    batchSizes.push(batch.length);
    return {
      basicPresences: batch.map((accountId) => ({
        accountId,
        availability: "unavailable",
      })),
    };
  });

  const presences = await api.getPresences(ids);

  assert.deepEqual(
    batchSizes.sort((a, b) => b - a),
    [100, 100, 50],
  );
  assert.deepEqual([...presences.keys()].sort(), ids);
  assert.equal(presences.get("1000")?.availability, "unavailable");
});

test("getPresences makes no request for an empty list", async () => {
  assert.equal((await noNetwork.getPresences([])).size, 0);
});

test("getPresences accepts empty entries for accounts PSN won't report on", async () => {
  // What PSN returns: one entry per requested account, in order, with `{}`
  // standing in for an account whose presence it does not share.
  const paths: string[] = [];
  const api = apiWithStub((path, options) => {
    paths.push(path);
    return {
      basicPresences: requestedIds(options).map((accountId) =>
        accountId === "2" ? {} : { accountId, availability: "unavailable" },
      ),
    };
  });

  const presences = await api.getPresences(["1", "2", "3"]);

  assert.deepEqual(paths, [BULK_PRESENCE_PATH]);
  assert.deepEqual([...presences.keys()], ["1", "3"]);
});

test("getPresences looks up accounts missing from a short bulk response", async () => {
  const singles: string[] = [];
  const api = apiWithStub((path, options) => {
    if (path === BULK_PRESENCE_PATH) {
      return {
        basicPresences: requestedIds(options)
          .filter((accountId) => accountId === "1")
          .map((accountId) => ({ accountId, availability: "availableToPlay" })),
      };
    }
    const id = singlePresenceId(path);
    singles.push(id);
    if (id === "3") throw new PsnApiError("presence is private", 403);
    return { basicPresence: { availability: "unavailable" } };
  });

  const presences = await api.getPresences(["1", "2", "3"]);

  assert.deepEqual(singles.sort(), ["2", "3"]);
  assert.deepEqual(
    [...presences],
    [
      ["1", { accountId: "1", availability: "availableToPlay" }],
      ["2", { availability: "unavailable" }],
    ],
  );
});

test("getPresences falls back to per-account lookups when a batch is rejected", async () => {
  let bulkCalls = 0;
  const api = apiWithStub((path) => {
    if (path === BULK_PRESENCE_PATH) {
      bulkCalls++;
      throw new PsnApiError("too many account ids", 400);
    }
    return { basicPresence: { availability: "availableToPlay" } };
  });

  const presences = await api.getPresences(["1", "2"]);

  assert.equal(bulkCalls, 1);
  assert.deepEqual([...presences.keys()], ["1", "2"]);
});

test("getPresences fails fast on errors that affect every request", async () => {
  for (const status of [401, 429, 503]) {
    const paths: string[] = [];
    const api = apiWithStub((path) => {
      paths.push(path);
      throw new PsnApiError(`HTTP ${status}`, status);
    });
    await assert.rejects(api.getPresences(["1", "2"]), { status });
    assert.deepEqual(paths, [BULK_PRESENCE_PATH], `HTTP ${status}`);
  }

  // The same applies once the per-account fallback is under way: stop rather
  // than repeat a throttled request for every remaining account.
  let singles = 0;
  const api = apiWithStub((path) => {
    if (path === BULK_PRESENCE_PATH) return { basicPresences: [] };
    singles++;
    throw new PsnApiError("rate limited", 429);
  });
  const ids = Array.from({ length: 40 }, (_, i) => String(i + 1));
  await assert.rejects(api.getPresences(ids), { status: 429 });
  assert.ok(
    singles <= 8,
    `expected at most one wave of lookups, got ${singles}`,
  );
});

test("getTrophyGroups and getGameTrophyTitles target the right endpoints", async () => {
  const calls: Array<{ path: string; options?: unknown }> = [];
  const api = apiWithStub((path, options) => {
    calls.push({ path, options });
    return {};
  });

  await api.getTrophyGroups("NPWR20188_00", "trophy2");
  await api.getGameTrophyTitles("me", ["PPSA01325_00", "CUSA00572_00"]);

  assert.deepEqual(calls, [
    {
      path: "/trophy/v1/npCommunicationIds/NPWR20188_00/trophyGroups",
      options: { query: { npServiceName: "trophy2" } },
    },
    {
      path: "/trophy/v1/users/me/titles/trophyTitles",
      options: { query: { npTitleIds: "PPSA01325_00,CUSA00572_00" } },
    },
  ]);
});

/** A trophy list endpoint that serves `total` trophies in pages of `pageSize`. */
function pagedTrophies(total: number, pageSize: number) {
  const calls: Array<{ path: string; query: Record<string, unknown> }> = [];
  const api = apiWithStub((path, options) => {
    const { query } = options as { query: Record<string, unknown> };
    calls.push({ path, query });
    const offset = query.offset as number;
    const end = Math.min(offset + pageSize, total);
    return {
      trophySetVersion: "01.00",
      hasTrophyGroups: false,
      trophies: Array.from({ length: end - offset }, (_, i) => ({
        trophyId: offset + i,
      })),
      totalItemCount: total,
      ...(end < total ? { nextOffset: end } : {}),
    };
  });
  return { api, calls };
}

test("getAllTitleTrophies and getAllEarnedTrophies read a short list in one request", async () => {
  const { api, calls } = pagedTrophies(3, 200);

  const defined = await api.getAllTitleTrophies("NPWR20188_00", "trophy2");
  const earned = await api.getAllEarnedTrophies(
    "42",
    "NPWR20188_00",
    "trophy",
    "001",
  );

  assert.deepEqual(defined, {
    trophySetVersion: "01.00",
    hasTrophyGroups: false,
    trophies: [{ trophyId: 0 }, { trophyId: 1 }, { trophyId: 2 }],
    totalItemCount: 3,
  });
  assert.equal(earned.trophies.length, 3);
  assert.deepEqual(calls, [
    {
      path: "/trophy/v1/npCommunicationIds/NPWR20188_00/trophyGroups/all/trophies",
      query: { npServiceName: "trophy2", limit: 200, offset: 0 },
    },
    {
      path: "/trophy/v1/users/42/npCommunicationIds/NPWR20188_00/trophyGroups/001/trophies",
      query: { npServiceName: "trophy", limit: 200, offset: 0 },
    },
  ]);
});

test("getAllTitleTrophies follows nextOffset until the list is complete", async () => {
  const { api, calls } = pagedTrophies(450, 200);

  const result = await api.getAllTitleTrophies("NPWR20188_00", "trophy2");

  assert.deepEqual(
    calls.map((call) => call.query.offset),
    [0, 200, 400],
  );
  assert.deepEqual(
    result.trophies.map((trophy) => trophy.trophyId),
    Array.from({ length: 450 }, (_, i) => i),
  );
  assert.equal("nextOffset" in result, false);
});

test("getAllTitleTrophies stops when nextOffset fails to advance", async () => {
  let requests = 0;
  const api = apiWithStub(() => {
    requests++;
    return {
      trophySetVersion: "01.00",
      hasTrophyGroups: false,
      trophies: [{ trophyId: requests }],
      totalItemCount: 99,
      nextOffset: 1,
    };
  });

  const result = await api.getAllTitleTrophies("NPWR20188_00", "trophy2");

  assert.equal(requests, 2);
  assert.equal(result.trophies.length, 2);
});

/** A game list endpoint serving `total` entries under `key`, `pageSize` at a time. */
function pagedList(
  key: "titles" | "trophyTitles",
  total: number,
  pageSize: number,
  { reportNextOffset = true, reportTotal = true } = {},
) {
  const calls: Array<{ path: string; query: Record<string, unknown> }> = [];
  const api = apiWithStub((path, options) => {
    const { query } = options as { query: Record<string, unknown> };
    calls.push({ path, query });
    const offset = query.offset as number;
    const end = Math.min(
      offset + Math.min(pageSize, query.limit as number),
      total,
    );
    return {
      [key]: Array.from({ length: Math.max(end - offset, 0) }, (_, i) => ({
        titleId: `GAME${offset + i}`,
      })),
      ...(reportTotal ? { totalItemCount: total } : {}),
      ...(reportNextOffset && end < total ? { nextOffset: end } : {}),
    };
  });
  return { api, calls };
}

test("getAllPlayedGames reads every page of a play history, 200 games at a time", async () => {
  const { api, calls } = pagedList("titles", 450, 200);

  const games = await api.getAllPlayedGames("42");

  assert.deepEqual(
    games.map((game) => game.titleId),
    Array.from({ length: 450 }, (_, i) => `GAME${i}`),
  );
  assert.deepEqual(calls, [
    {
      path: "/gamelist/v2/users/42/titles",
      query: {
        categories: "ps4_game,ps5_native_game,pspc_game",
        limit: 200,
        offset: 0,
      },
    },
    {
      path: "/gamelist/v2/users/42/titles",
      query: {
        categories: "ps4_game,ps5_native_game,pspc_game",
        limit: 200,
        offset: 200,
      },
    },
    {
      path: "/gamelist/v2/users/42/titles",
      query: {
        categories: "ps4_game,ps5_native_game,pspc_game",
        limit: 200,
        offset: 400,
      },
    },
  ]);
});

test("getAllPlayedGames pages by the games read when PSN reports no nextOffset", async () => {
  const { api, calls } = pagedList("titles", 450, 200, {
    reportNextOffset: false,
  });

  const games = await api.getAllPlayedGames("me");

  assert.equal(games.length, 450);
  assert.deepEqual(
    calls.map((call) => call.query.offset),
    [0, 200, 400],
  );
});

test("getAllPlayedGames stops at an empty page when PSN reports no total", async () => {
  const { api, calls } = pagedList("titles", 400, 200, {
    reportNextOffset: false,
    reportTotal: false,
  });

  const games = await api.getAllPlayedGames("me");

  assert.equal(games.length, 400);
  assert.deepEqual(
    calls.map((call) => call.query.offset),
    [0, 200, 400],
  );
});

test("getAllPlayedGames reads a list PSN returns nothing for as empty", async () => {
  const api = apiWithStub(() => ({}));
  assert.deepEqual(await api.getAllPlayedGames("42"), []);
});

test("getAllTrophyTitles follows nextOffset through a trophy list, 800 titles at a time", async () => {
  const { api, calls } = pagedList("trophyTitles", 1000, 800);

  const titles = await api.getAllTrophyTitles("42");

  assert.equal(titles.length, 1000);
  assert.deepEqual(calls, [
    {
      path: "/trophy/v1/users/42/trophyTitles",
      query: { limit: 800, offset: 0 },
    },
    {
      path: "/trophy/v1/users/42/trophyTitles",
      query: { limit: 800, offset: 800 },
    },
  ]);
});

test("getAllTrophyTitles follows the offsets PSN reports when it serves smaller pages", async () => {
  const { api, calls } = pagedList("trophyTitles", 250, 100);

  const titles = await api.getAllTrophyTitles("me");

  assert.equal(titles.length, 250);
  assert.deepEqual(
    calls.map((call) => call.query.offset),
    [0, 100, 200],
  );
});

test("getAllTrophyTitles stops when nextOffset fails to advance", async () => {
  let requests = 0;
  const api = apiWithStub(() => {
    requests++;
    return {
      trophyTitles: [{ npCommunicationId: `NPWR${requests}` }],
      totalItemCount: 99,
      nextOffset: 1,
    };
  });

  const titles = await api.getAllTrophyTitles("me");

  assert.equal(requests, 2);
  assert.equal(titles.length, 2);
});

const TROPHY_SET_LOOKUP_PATH = "/trophy/v1/users/42/titles/trophyTitles";

/** A title id lookup that answers for each requested id, unless it is in `unknown`. */
function trophySetLookup(unknown: string[] = []) {
  const requests: string[] = [];
  const api = apiWithStub((path, options) => {
    assert.equal(path, TROPHY_SET_LOOKUP_PATH);
    const { npTitleIds } = (options as { query: { npTitleIds: string } }).query;
    requests.push(npTitleIds);
    const ids = npTitleIds.split(",");
    if (ids.some((id) => unknown.includes(id))) {
      throw new PsnApiError("Resource not found", 404);
    }
    return {
      // PSN answers in its own order.
      titles: ids.reverse().map((id) => ({
        npTitleId: id,
        trophyTitles:
          id === "NOTROPHIES"
            ? []
            : [{ npCommunicationId: `SET_${id}`, npServiceName: "trophy2" }],
      })),
    };
  });
  return { api, requests };
}

test("getTrophySetsByTitleId looks title ids up five at a time, keyed by title id", async () => {
  const { api, requests } = trophySetLookup();
  const ids = ["A", "B", "C", "D", "E", "NOTROPHIES", "G"];

  const sets = await api.getTrophySetsByTitleId("42", ids);

  assert.deepEqual(requests.sort(), ["A,B,C,D,E", "NOTROPHIES,G"]);
  assert.deepEqual(
    Object.fromEntries(sets),
    Object.fromEntries(
      ids.map((id) => [
        id,
        id === "NOTROPHIES"
          ? []
          : [{ npCommunicationId: `SET_${id}`, npServiceName: "trophy2" }],
      ]),
    ),
  );
});

test("getTrophySetsByTitleId makes no request for an empty list", async () => {
  assert.equal((await noNetwork.getTrophySetsByTitleId("42", [])).size, 0);
});

test("getTrophySetsByTitleId looks a rejected batch up one title id at a time", async () => {
  const { api, requests } = trophySetLookup(["B"]);

  const sets = await api.getTrophySetsByTitleId("42", ["A", "B", "C"]);

  assert.deepEqual(requests, ["A,B,C", "A", "B", "C"]);
  assert.deepEqual([...sets.keys()], ["A", "C"]);
});

test("getTrophySetsByTitleId leaves out a lone title id PSN does not know", async () => {
  const { api, requests } = trophySetLookup(["A"]);

  const sets = await api.getTrophySetsByTitleId("42", ["A"]);

  assert.deepEqual(requests, ["A"]);
  assert.equal(sets.size, 0);
});

test("getTrophySetsByTitleId fails on errors that affect every request", async () => {
  for (const status of [401, 429, 503]) {
    const requests: string[] = [];
    const api = apiWithStub((_path, options) => {
      requests.push(
        (options as { query: { npTitleIds: string } }).query.npTitleIds,
      );
      throw new PsnApiError(`HTTP ${status}`, status);
    });
    await assert.rejects(api.getTrophySetsByTitleId("42", ["A", "B"]), {
      status,
    });
    assert.deepEqual(requests, ["A,B"], `HTTP ${status}`);
  }
});

const DAY_MS = 24 * 60 * 60 * 1000;
const NEWEST_UPDATE = Date.parse("2026-12-20T12:00:00Z");

/**
 * A trophy list of `total` games in PSN's order: most recently updated first,
 * here each a day before the one above it.
 */
function trophyTitlesByRecency(total: number) {
  const calls: Array<{ limit: number; offset: number }> = [];
  const api = apiWithStub((_path, options) => {
    const { query } = options as { query: { limit: number; offset: number } };
    calls.push(query);
    const end = Math.min(query.offset + query.limit, total);
    return {
      trophyTitles: Array.from({ length: end - query.offset }, (_, i) => ({
        npCommunicationId: `NPWR${query.offset + i}`,
        lastUpdatedDateTime: new Date(
          NEWEST_UPDATE - (query.offset + i) * DAY_MS,
        ).toISOString(),
      })),
      totalItemCount: total,
      ...(end < total ? { nextOffset: end } : {}),
    };
  });
  return { api, calls };
}

test("getTrophyTitlesUpdatedSince reads no further back than the moment asked for", async () => {
  const { api, calls } = trophyTitlesByRecency(250);

  const titles = await api.getTrophyTitlesUpdatedSince(
    "42",
    NEWEST_UPDATE - 2.5 * DAY_MS,
  );

  assert.deepEqual(
    titles.map((title) => title.npCommunicationId),
    ["NPWR0", "NPWR1", "NPWR2"],
  );
  assert.deepEqual(calls, [{ limit: 100, offset: 0 }]);
});

test("getTrophyTitlesUpdatedSince keeps reading while a whole page is recent enough", async () => {
  const { api, calls } = trophyTitlesByRecency(250);

  const titles = await api.getTrophyTitlesUpdatedSince(
    "me",
    NEWEST_UPDATE - 149.5 * DAY_MS,
  );

  assert.equal(titles.length, 150);
  assert.equal(titles.at(-1)?.npCommunicationId, "NPWR149");
  assert.deepEqual(calls, [
    { limit: 100, offset: 0 },
    { limit: 100, offset: 100 },
  ]);
});

test("getTrophyTitlesUpdatedSince stops at the end of a list that is recent throughout", async () => {
  const { api, calls } = trophyTitlesByRecency(100);

  const titles = await api.getTrophyTitlesUpdatedSince("me", 0);

  assert.equal(titles.length, 100);
  assert.deepEqual(calls, [{ limit: 100, offset: 0 }]);
});

test("getTrophyTitlesUpdatedSince reads a list PSN returns nothing for as empty", async () => {
  const api = apiWithStub(() => ({}));
  assert.deepEqual(await api.getTrophyTitlesUpdatedSince("42", 0), []);
});

/** The query a persisted GraphQL request carried, as the HTTP client got it. */
function graphqlQuery(options: unknown) {
  const { api, headers, query } = options as {
    api: string;
    headers: Record<string, string>;
    query: { operationName: string; variables: string; extensions: string };
  };
  return {
    api,
    headers,
    operationName: query.operationName,
    variables: JSON.parse(query.variables) as Record<string, unknown>,
    extensions: JSON.parse(query.extensions) as Record<string, unknown>,
  };
}

test("getAllPurchasedGames reads the whole library, 1000 games at a time, without play time", async () => {
  const total = 1500;
  const requests: Array<{ path: string; variables: Record<string, unknown> }> =
    [];
  const api = apiWithStub((path, options) => {
    const { variables } = graphqlQuery(options);
    requests.push({ path, variables });
    const start = variables.start as number;
    const size = Math.min(variables.size as number, total - start);
    return {
      data: {
        purchasedTitlesRetrieve: {
          games: Array.from({ length: size }, (_, i) => ({
            titleId: `GAME${start + i}`,
          })),
          pageInfo: {
            isLast: start + size >= total,
            offset: start,
            size,
            totalCount: total,
          },
        },
      },
    };
  });

  const games = await api.getAllPurchasedGames();

  assert.equal(games.length, 1500);
  assert.equal(games.at(-1)?.titleId, "GAME1499");
  // Only the library is read: no play history lookups.
  assert.deepEqual(
    requests.map(({ path, variables }) => [
      path,
      variables.size,
      variables.start,
    ]),
    [
      ["/graphql/v1/op", 1000, 0],
      ["/graphql/v1/op", 1000, 1000],
    ],
  );
  assert.deepEqual(requests[0].variables, {
    isActive: true,
    platform: ["ps4", "ps5"],
    size: 1000,
    start: 0,
    sortBy: "ACTIVE_DATE",
    sortDirection: "desc",
  });
});

const WISHLISTED = {
  __typename: "Product",
  id: "EP0001-PPSA00001_00-0000000000000001",
  name: "Example Game",
  platforms: ["PS5"],
  boxArt: { url: "https://img.example/1.png" },
  price: {
    basePrice: "€59,99",
    discountedPrice: "€29,99",
    discountText: "-50%",
  },
  localizedStoreDisplayClassification: "Full Game",
};

test("getWishlist runs the wishlist's persisted query on the authenticated web API", async () => {
  const requests: Array<ReturnType<typeof graphqlQuery> & { path: string }> =
    [];
  const api = apiWithStub((path, options) => {
    requests.push({ path, ...graphqlQuery(options) });
    return { data: { storeWishlistSecure: [WISHLISTED] } };
  });

  assert.deepEqual(await api.getWishlist(), [WISHLISTED]);
  assert.deepEqual(requests, [
    {
      path: "/graphql/v1/op",
      api: "web",
      headers: { "apollo-require-preflight": "true" },
      operationName: "storeRetrieveWishlist",
      variables: {},
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash:
            "1fa88dd6c70279e3d914f7ba535b2558a7e45821d030cb2a63a8e450963d12c3",
        },
      },
    },
  ]);
});

test("getWishlist keeps an item PSN cannot price, whatever error comes with it", async () => {
  const unpriced = { ...WISHLISTED, id: "EP0002-CUSA00002_00-X", price: null };
  const api = apiWithStub(() => ({
    data: { storeWishlistSecure: [WISHLISTED, unpriced, null] },
    errors: [
      { message: "Product not available for [EP0002-CUSA00002_00-X, NL, nl]" },
    ],
  }));

  assert.deepEqual(await api.getWishlist(), [WISHLISTED, unpriced]);
});

test("getWishlist fails with PSN's reason when no wishlist comes back", async () => {
  const denied = apiWithStub(() => ({
    data: { storeWishlistSecure: null },
    errors: [{ message: "Access denied! You need to be authorized." }],
  }));
  await assert.rejects(
    denied.getWishlist(),
    /^Error: PSN wishlist query failed: Access denied! You need to be authorized\.$/,
  );

  const empty = apiWithStub(() => ({}));
  await assert.rejects(
    empty.getWishlist(),
    /^Error: PSN wishlist query failed: PSN returned no wishlist\.$/,
  );
});

test("getProductRating reads a product's store rating with the signed-in account's own region", async () => {
  const requests: Array<ReturnType<typeof graphqlQuery> & { path: string }> =
    [];
  const api = apiWithStub((path, options) => {
    requests.push({ path, ...graphqlQuery(options) });
    return {
      data: {
        productRetrieve: {
          id: "EP0001-PPSA00001_00-X",
          name: "Game",
          storeDisplayClassification: "FULL_GAME",
          starRating: {
            averageRating: 4.62,
            averageRatingForDisplay: "4.62",
            ratingsDistribution: [],
            totalRatingsCount: 69095,
          },
        },
      },
    };
  });

  assert.deepEqual(await api.getProductRating("EP0001-PPSA00001_00-X"), {
    averageRating: 4.62,
    totalRatingsCount: 69095,
    type: "FULL_GAME",
  });
  // No locale header: PSN then uses the account's region, not PSN_STORE_LOCALE.
  assert.deepEqual(requests, [
    {
      path: "/graphql/v1/op",
      api: "web",
      headers: { "apollo-require-preflight": "true" },
      operationName: "wcaProductStarRatingRetrive",
      variables: { productId: "EP0001-PPSA00001_00-X" },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash:
            "799fa113378f699281e0eda3154c54e03d763f6a98ad9a1378d58b1c2cb76cec",
        },
      },
    },
  ]);
});

test("getProductRating reports no rating for a product the store does not list or nobody rated", async () => {
  for (const response of [
    {
      data: { productRetrieve: null },
      errors: [
        {
          message:
            "Store Front: There is no required storefront for this product.",
        },
      ],
    },
    { data: { productRetrieve: { starRating: null } } },
    {
      data: {
        productRetrieve: {
          starRating: { averageRating: 0, totalRatingsCount: 0 },
        },
      },
    },
  ]) {
    const api = apiWithStub(() => response);
    assert.equal(await api.getProductRating("EP0001-X"), undefined);
  }
});

test("a persisted query PSN has retired is reported as needing an update", async () => {
  const body = { message: "Query 1fa8 not whitelisted" };
  const api = apiWithStub(() => {
    throw new PsnApiError(
      "PSN API request to /graphql/v1/op failed with HTTP 400: Query 1fa8 not whitelisted",
      400,
      body,
    );
  });

  await assert.rejects(api.getWishlist(), (error) => {
    assert.ok(error instanceof PsnApiError);
    assert.equal(error.status, 400);
    assert.equal(error.body, body);
    assert.match(
      error.message,
      /HTTP 400: Query 1fa8 not whitelisted\. PSN has changed its storeRetrieveWishlist query, so psn-mcp needs updating\.$/,
    );
    return true;
  });
  await assert.rejects(
    api.getAllPurchasedGames(),
    /PSN has changed its getPurchasedGameList query, so psn-mcp needs updating\.$/,
  );
});

test("a persisted query failing for another reason is passed on unchanged", async () => {
  const failure = new PsnApiError("PSN API request failed with HTTP 503", 503);
  const api = apiWithStub(() => {
    throw failure;
  });

  await assert.rejects(api.getWishlist(), (error) => error === failure);
});
