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
