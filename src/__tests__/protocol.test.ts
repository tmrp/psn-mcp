import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type JSONRPCMessage,
  type RequestId,
  type Transport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { PsnApi } from "../psn/api.js";
import { TokenManager } from "../psn/auth.js";
import { PsnStore } from "../psn/store.js";
import { createPsnMcpServer } from "../server.js";

const EXPECTED_TOOLS = [
  "psn_auth_status",
  "psn_begin_login",
  "psn_complete_login",
  "psn_cancel_login",
  "psn_get_profile",
  "psn_search_players",
  "psn_get_friends",
  "psn_get_presence",
  "psn_get_friends_presence",
  "psn_find_game",
  "psn_get_trophy_summary",
  "psn_get_trophy_titles",
  "psn_get_title_trophies",
  "psn_get_earned_trophies",
  "psn_get_trophy_progress",
  "psn_get_played_games",
  "psn_get_purchased_games",
  "psn_get_store_deals",
  "psn_get_store_product",
  "psn_search_store",
];

type ResponseResolver = (message: JSONRPCMessage) => void;

class TestTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  readonly started: Promise<void>;
  private markStarted!: () => void;
  private readonly responses = new Map<RequestId, ResponseResolver>();

  constructor() {
    this.started = new Promise((resolve) => {
      this.markStarted = resolve;
    });
  }

  async start(): Promise<void> {
    this.markStarted();
  }

  async close(): Promise<void> {
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const id = "id" in message ? message.id : undefined;
    if ("method" in message || id === null || id === undefined) {
      return;
    }
    this.responses.get(id)?.(message);
  }

  request(message: JSONRPCMessage): Promise<JSONRPCMessage> {
    const id = "id" in message ? message.id : undefined;
    assert.ok(id !== null && id !== undefined);
    assert.ok(this.onmessage, "transport has not been started");

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`timed out waiting for response ${id}`)),
        1_000,
      );
      this.responses.set(id, (response) => {
        clearTimeout(timeout);
        this.responses.delete(id);
        resolve(response);
      });
      this.onmessage?.(message);
    });
  }

  notify(message: JSONRPCMessage): void {
    assert.ok(this.onmessage, "transport has not been started");
    this.onmessage(message);
  }
}

function buildTestServer(psn = {} as PsnApi) {
  return createPsnMcpServer(
    "test-version",
    psn,
    new PsnStore(),
    new TokenManager(),
  );
}

function resultOf(message: JSONRPCMessage): Record<string, unknown> {
  assert.ok("result" in message, "expected a JSON-RPC result");
  return message.result as Record<string, unknown>;
}

function toolNames(result: Record<string, unknown>): string[] {
  return (result.tools as Array<{ name: string }>).map((tool) => tool.name);
}

test("stdio serves legacy clients and lists all tools", async () => {
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(), { transport });

  try {
    await transport.started;
    const initialize = resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-test", version: "1.0.0" },
        },
      }),
    );
    assert.equal(initialize.protocolVersion, "2025-11-25");

    transport.notify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const tools = resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    );

    assert.deepEqual(toolNames(tools), EXPECTED_TOOLS);
    assert.equal("ttlMs" in tools, false);
  } finally {
    await handle.close();
  }
});

test("purchased-games tool applies defaults, validates inputs, and reports API errors", async () => {
  const calls: unknown[] = [];
  let fail = false;
  const library = {
    games: [
      { titleId: "PPSA00001_00", name: "Unplayed game", isPreOrder: true },
    ],
    nextOffset: 50,
  };
  const psn = {
    getPurchasedGames: async (options: unknown) => {
      calls.push(options);
      if (fail) throw new Error("PSN library unavailable");
      return library;
    },
  } as unknown as PsnApi;
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  let id = 0;
  const callTool = async (args: Record<string, unknown>) =>
    resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name: "psn_get_purchased_games",
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "library-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    );

  try {
    await transport.started;
    const result = await callTool({});
    assert.deepEqual(calls, [
      {
        limit: 50,
        offset: 0,
        platform: ["ps4", "ps5"],
        isActive: true,
        sortDirection: "desc",
        includePlayTime: true,
      },
    ]);
    assert.deepEqual(
      JSON.parse((result.content as Array<{ text: string }>)[0].text),
      library,
    );

    const options = {
      limit: 10,
      offset: 20,
      platform: ["ps4"],
      isActive: false,
      membership: "NONE",
      sortDirection: "asc",
      includePlayTime: false,
    };
    await callTool(options);
    assert.deepEqual(calls[1], options);

    for (const invalid of [
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: 0.5 },
      { platform: [] },
      { platform: ["ps3"] },
      { membership: "invalid" },
      { sortDirection: "invalid" },
      { isActive: "true" },
      { includePlayTime: "true" },
    ]) {
      const result = await callTool(invalid);
      assert.equal(result.isError, true);
    }
    assert.equal(calls.length, 2, "invalid input must not call PSN");

    fail = true;
    const error = await callTool({});
    assert.equal(error.isError, true);
    assert.match(
      (error.content as Array<{ text: string }>)[0].text,
      /PSN library unavailable/,
    );
  } finally {
    await handle.close();
  }
});

test("friends-presence tool defaults to online friends and validates inputs", async () => {
  const friendsCalls: unknown[][] = [];
  const profileCalls: string[] = [];
  const psn = {
    resolveAccountId: async (user: string) => user,
    getFriends: async (...args: unknown[]) => {
      friendsCalls.push(args);
      return { friends: ["1", "2"], totalItemCount: 2 };
    },
    getPresences: async () =>
      new Map([
        ["1", { accountId: "1", availability: "unavailable" }],
        ["2", { accountId: "2", availability: "availableToPlay" }],
      ]),
    getProfile: async (id: string) => {
      profileCalls.push(id);
      return { onlineId: `Player_${id}` };
    },
  } as unknown as PsnApi;
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  let id = 0;
  const callTool = async (args: Record<string, unknown>) =>
    resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name: "psn_get_friends_presence",
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "presence-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    );

  try {
    await transport.started;
    const result = await callTool({});
    assert.deepEqual(friendsCalls, [["me", 500, 0]]);
    assert.deepEqual(profileCalls, ["2"]);
    assert.deepEqual(
      JSON.parse((result.content as Array<{ text: string }>)[0].text),
      {
        totalItemCount: 2,
        checkedCount: 2,
        onlineCount: 1,
        presenceUnavailableCount: 0,
        friends: [
          {
            accountId: "2",
            onlineId: "Player_2",
            availability: "availableToPlay",
          },
        ],
      },
    );

    await callTool({ onlineOnly: false, limit: 10, offset: 20 });
    assert.deepEqual(friendsCalls[1], ["me", 10, 20]);
    assert.deepEqual(profileCalls.slice(1).sort(), ["1", "2"]);

    for (const invalid of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { offset: -1 },
      { onlineOnly: "true" },
      { user: 123 },
    ]) {
      const result = await callTool(invalid);
      assert.equal(result.isError, true);
    }
    assert.equal(friendsCalls.length, 2, "invalid input must not call PSN");
  } finally {
    await handle.close();
  }
});

test("trophy-progress tool defaults to unearned trophies and validates inputs", async () => {
  const calls: unknown[][] = [];
  const record =
    (name: string, result: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result;
    };
  const trophyList = (trophies: unknown[]) => ({
    trophySetVersion: "01.00",
    hasTrophyGroups: false,
    trophies,
    totalItemCount: trophies.length,
  });
  const psn = {
    resolveAccountId: async (user: string) => user,
    getGameTrophyTitles: record("getGameTrophyTitles", {
      titles: [
        {
          npTitleId: "PPSA00001_00",
          trophyTitles: [
            {
              npServiceName: "trophy2",
              npCommunicationId: "NPWR00001_00",
              trophyTitleName: "Example Game",
            },
          ],
        },
      ],
    }),
    getTrophyGroups: record("getTrophyGroups", {
      trophyTitleName: "Example Game",
      trophyTitlePlatform: "PS5",
      trophyGroups: [
        { trophyGroupId: "default", trophyGroupName: "Example Game" },
      ],
    }),
    getAllTitleTrophies: record(
      "getAllTitleTrophies",
      trophyList([
        {
          trophyId: 0,
          trophyType: "bronze",
          trophyName: "First Steps",
          trophyGroupId: "default",
        },
        {
          trophyId: 1,
          trophyType: "gold",
          trophyName: "The End",
          trophyGroupId: "default",
        },
      ]),
    ),
    getAllEarnedTrophies: record(
      "getAllEarnedTrophies",
      trophyList([
        { trophyId: 0, earned: true, earnedDateTime: "2026-11-02T20:00:00Z" },
        { trophyId: 1, earned: false, trophyEarnedRate: "34.0" },
      ]),
    ),
  } as unknown as PsnApi;
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  let id = 0;
  const callTool = async (args: Record<string, unknown>) =>
    resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name: "psn_get_trophy_progress",
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "trophy-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    );

  try {
    await transport.started;
    const result = await callTool({ titleId: "PPSA00001_00" });
    assert.deepEqual(calls, [
      ["getGameTrophyTitles", "me", ["PPSA00001_00"]],
      ["getTrophyGroups", "NPWR00001_00", "trophy2"],
      ["getAllTitleTrophies", "NPWR00001_00", "trophy2", "all"],
      ["getAllEarnedTrophies", "me", "NPWR00001_00", "trophy2", "all"],
    ]);
    assert.deepEqual(
      JSON.parse((result.content as Array<{ text: string }>)[0].text),
      {
        npCommunicationId: "NPWR00001_00",
        npServiceName: "trophy2",
        trophyTitleName: "Example Game",
        trophyTitlePlatform: "PS5",
        earnedCount: 1,
        trophyCount: 2,
        earnedTrophies: { bronze: 1, silver: 0, gold: 0, platinum: 0 },
        definedTrophies: { bronze: 1, silver: 0, gold: 1, platinum: 0 },
        trophyGroups: [
          {
            trophyGroupId: "default",
            trophyGroupName: "Example Game",
            earnedCount: 1,
            trophyCount: 2,
          },
        ],
        status: "unearned",
        trophies: [
          {
            trophyId: 1,
            trophyType: "gold",
            trophyName: "The End",
            trophyGroupId: "default",
            earned: false,
            trophyEarnedRate: "34.0",
          },
        ],
      },
    );

    calls.length = 0;
    await callTool({
      user: "123",
      npCommunicationId: "NPWR00009_00",
      npServiceName: "trophy",
      status: "all",
      trophyGroupId: "001",
    });
    assert.deepEqual(calls, [
      ["getTrophyGroups", "NPWR00009_00", "trophy"],
      ["getAllTitleTrophies", "NPWR00009_00", "trophy", "001"],
      ["getAllEarnedTrophies", "123", "NPWR00009_00", "trophy", "001"],
    ]);

    calls.length = 0;
    for (const invalid of [
      {},
      { npCommunicationId: "NPWR00001_00" },
      { titleId: "PPSA00001_00", status: "missing" },
      { titleId: "PPSA00001_00", npServiceName: "trophy3" },
      { titleId: 123 },
      { titleId: "PPSA00001_00", trophyGroupId: 1 },
    ]) {
      const result = await callTool(invalid);
      assert.equal(result.isError, true);
    }
    assert.deepEqual(calls, [], "invalid input must not call PSN");
  } finally {
    await handle.close();
  }
});

test("profile tool looks up the authenticated account by default", async () => {
  const calls: unknown[][] = [];
  const psn = {
    resolveAccountId: async (user: string) => user,
    getProfile: async (...args: unknown[]) => {
      calls.push(args);
      return { onlineId: "Some_Player" };
    },
  } as unknown as PsnApi;
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  let id = 0;
  const callTool = async (args: Record<string, unknown>) =>
    resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name: "psn_get_profile",
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "profile-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    );

  try {
    await transport.started;
    const result = await callTool({});
    assert.deepEqual(
      JSON.parse((result.content as Array<{ text: string }>)[0].text),
      { onlineId: "Some_Player" },
    );
    await callTool({ user: "Other_Player" });
    assert.deepEqual(calls, [["me"], ["Other_Player"]]);

    assert.equal((await callTool({ user: 5 })).isError, true);
    assert.equal(calls.length, 2, "invalid input must not call PSN");
  } finally {
    await handle.close();
  }
});

test("find-game tool searches the authenticated account by default and validates inputs", async () => {
  const calls: unknown[][] = [];
  const psn = {
    resolveAccountId: async (user: string) => user,
    getAllPlayedGames: async (...args: unknown[]) => {
      calls.push(["getAllPlayedGames", ...args]);
      return [
        {
          titleId: "PPSA00001_00",
          name: "Example Game",
          localizedName: "Example Game",
          imageUrl: "https://example.test/game.png",
          category: "ps5_native_game",
          playCount: 4,
          playDuration: "PT12H30M",
          lastPlayedDateTime: "2026-12-01T10:00:00Z",
        },
        { titleId: "PPSA00002_00", name: "Other Game", category: "ps4_game" },
      ];
    },
    getAllTrophyTitles: async (...args: unknown[]) => {
      calls.push(["getAllTrophyTitles", ...args]);
      return [
        {
          npServiceName: "trophy2",
          npCommunicationId: "NPWR00001_00",
          trophyTitleName: "Example Game",
          trophyTitleIconUrl: "https://example.test/trophies.png",
          trophyTitlePlatform: "PS5",
          hasTrophyGroups: false,
          definedTrophies: { bronze: 1, silver: 0, gold: 1, platinum: 0 },
          progress: 50,
          earnedTrophies: { bronze: 1, silver: 0, gold: 0, platinum: 0 },
          lastUpdatedDateTime: "2026-12-01T11:00:00Z",
        },
      ];
    },
    getTrophySetsByTitleId: async (...args: unknown[]) => {
      calls.push(["getTrophySetsByTitleId", ...args]);
      return new Map([
        [
          "PPSA00001_00",
          [
            {
              npServiceName: "trophy2",
              npCommunicationId: "NPWR00001_00",
              trophyTitleName: "Example Game",
            },
          ],
        ],
      ]);
    },
  } as unknown as PsnApi;
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  let id = 0;
  const callTool = async (args: Record<string, unknown>) =>
    resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: {
          name: "psn_find_game",
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "find-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    );

  try {
    await transport.started;
    const result = await callTool({ query: "example" });
    assert.deepEqual(calls, [
      ["getAllPlayedGames", "me"],
      ["getAllTrophyTitles", "me"],
      ["getTrophySetsByTitleId", "me", ["PPSA00001_00"]],
    ]);
    assert.deepEqual(
      JSON.parse((result.content as Array<{ text: string }>)[0].text),
      {
        query: "example",
        games: [
          {
            name: "Example Game",
            titleId: "PPSA00001_00",
            category: "ps5_native_game",
            playDuration: "PT12H30M",
            playCount: 4,
            lastPlayedDateTime: "2026-12-01T10:00:00Z",
            trophySets: [
              {
                npCommunicationId: "NPWR00001_00",
                npServiceName: "trophy2",
                trophyTitleName: "Example Game",
                trophyTitlePlatform: "PS5",
                progress: 50,
                earnedTrophies: { bronze: 1, silver: 0, gold: 0, platinum: 0 },
                definedTrophies: { bronze: 1, silver: 0, gold: 1, platinum: 0 },
                lastUpdatedDateTime: "2026-12-01T11:00:00Z",
              },
            ],
          },
        ],
        truncated: false,
        playedGamesChecked: 2,
        trophyTitlesChecked: 1,
      },
    );

    // The default limit of 10 applies; a limit of 1 leaves a match out.
    const limited = await callTool({ user: "123", query: "game", limit: 1 });
    const { games, truncated } = JSON.parse(
      (limited.content as Array<{ text: string }>)[0].text,
    );
    assert.equal(games.length, 1);
    assert.equal(truncated, true);
    assert.deepEqual(calls.slice(3, 5), [
      ["getAllPlayedGames", "123"],
      ["getAllTrophyTitles", "123"],
    ]);

    calls.length = 0;
    for (const invalid of [
      {},
      { query: "" },
      { query: "?!" },
      { query: 7 },
      { query: "example", limit: 0 },
      { query: "example", limit: 51 },
      { query: "example", limit: 2.5 },
      { query: "example", user: 5 },
    ]) {
      const result = await callTool(invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
    }
    assert.deepEqual(calls, [], "invalid input must not call PSN");
  } finally {
    await handle.close();
  }
});

test("stdio serves 2026-07-28 clients with cacheable discovery and tool lists", async () => {
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(), { transport });
  const envelope = {
    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
    [CLIENT_INFO_META_KEY]: { name: "modern-test", version: "1.0.0" },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };

  try {
    await transport.started;
    const discovery = resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: { _meta: envelope },
      } as JSONRPCMessage),
    );
    assert.equal(discovery.ttlMs, 300_000);
    assert.equal(discovery.cacheScope, "public");

    const tools = resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { _meta: envelope },
      } as JSONRPCMessage),
    );

    assert.deepEqual(toolNames(tools), EXPECTED_TOOLS);
    assert.equal(tools.ttlMs, 300_000);
    assert.equal(tools.cacheScope, "public");
  } finally {
    await handle.close();
  }
});
