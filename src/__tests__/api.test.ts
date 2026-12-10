import { test } from "node:test";
import assert from "node:assert/strict";
import { PsnApi } from "../psn/api.js";
import { PsnApiError, type PsnHttpClient } from "../psn/http.js";

function apiWithStub(
  handler: (path: string, options?: unknown) => unknown,
): PsnApi {
  const http = {
    request: async (path: string, options?: unknown) => handler(path, options),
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
