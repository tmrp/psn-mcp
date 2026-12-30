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
import { PsnApiError } from "../psn/http.js";
import { PsnStore } from "../psn/store.js";
import { createPsnMcpServer, SERVER_INSTRUCTIONS } from "../server.js";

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
  "psn_get_recent_trophies",
  "psn_get_closest_platinums",
  "psn_compare_trophies",
  "psn_get_played_games",
  "psn_get_shared_games",
  "psn_get_purchased_games",
  "psn_get_backlog",
  "psn_get_wishlist",
  "psn_get_store_deals",
  "psn_get_store_product",
  "psn_search_store",
];

/** The tools that do something other than read: the browser sign-in steps. */
const LOGIN_STEP_TOOLS = [
  "psn_begin_login",
  "psn_complete_login",
  "psn_cancel_login",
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

/** Serves `psn` over a test transport and calls one of the server's tools. */
async function serveTool(psn: PsnApi, name: string) {
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(psn), { transport });
  await transport.started;
  let id = 0;
  return {
    close: () => handle.close(),
    /** The tool's JSON result, or its error text when the call failed. */
    call: async (args: Record<string, unknown>) => {
      const result = resultOf(
        await transport.request({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_INFO_META_KEY]: { name: "tool-test", version: "1.0.0" },
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
          },
        } as JSONRPCMessage),
      );
      const [{ text }] = result.content as Array<{ text: string }>;
      const isError = result.isError === true;
      return {
        isError,
        text,
        data: isError ? undefined : JSON.parse(text),
      };
    },
  };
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
    assert.equal(initialize.instructions, SERVER_INSTRUCTIONS);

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

test("find-game tool searches the purchased library only when asked", async () => {
  let libraryReads = 0;
  const psn = {
    resolveAccountId: async (user: string) => user,
    getOwnAccountId: async () => "1",
    getAllPlayedGames: async () => [],
    getAllTrophyTitles: async () => [],
    getTrophySetsByTitleId: async () => new Map(),
    getAllPurchasedGames: async () => {
      libraryReads++;
      return [
        {
          titleId: "PPSA00001_00",
          name: "Example Game",
          platform: "PS5",
          productId: "EP0001-PPSA00001_00-0000000000000000",
          entitlementId: "entitlement-1",
          membership: "PS_PLUS",
        },
      ];
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_find_game");

  try {
    const played = await tool.call({ query: "example" });
    assert.equal(libraryReads, 0);
    assert.deepEqual(played.data, {
      query: "example",
      games: [],
      truncated: false,
      playedGamesChecked: 0,
      trophyTitlesChecked: 0,
    });

    const owned = await tool.call({ query: "example", includePurchased: true });
    assert.equal(libraryReads, 1);
    assert.deepEqual(owned.data, {
      query: "example",
      games: [
        {
          name: "Example Game",
          titleId: "PPSA00001_00",
          purchased: [
            {
              productId: "EP0001-PPSA00001_00-0000000000000000",
              platform: "PS5",
              membership: "PS_PLUS",
            },
          ],
        },
      ],
      truncated: false,
      playedGamesChecked: 0,
      trophyTitlesChecked: 0,
      purchasedGamesChecked: 1,
    });

    const invalid = await tool.call({
      query: "example",
      includePurchased: "yes",
    });
    assert.equal(invalid.isError, true);
    assert.equal(libraryReads, 1, "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("played-games tool leaves out the bulk PSN sends with each game", async () => {
  const calls: unknown[][] = [];
  const media = {
    audios: [],
    videos: [],
    images: [{ url: "https://example.test/art.png", type: "MASTER" }],
  };
  const game = {
    titleId: "PPSA00001_00",
    name: "Example Game",
    localizedName: "Example Game",
    imageUrl: "https://example.test/icon.png",
    localizedImageUrl: "https://example.test/icon.png",
    category: "ps5_native_game",
    service: "ps_plus",
    sortableName: "example game",
    playCount: 3,
    concept: {
      id: 10000001,
      titleIds: ["PPSA00001_00", "CUSA00001_00"],
      name: "Example Game",
      media,
      genres: ["ACTION", "ADVENTURE"],
      localizedName: {
        defaultLanguage: "en-US",
        metadata: { "en-US": "Example Game", "de-DE": "Beispielspiel" },
      },
      country: "US",
      language: "en",
    },
    media,
    firstPlayedDateTime: "2026-01-02T10:00:00.000000Z",
    lastPlayedDateTime: "2026-02-03T20:00:00.000000Z",
    playDuration: "PT12H30M",
  };
  const psn = {
    resolveAccountId: async (user: string) => user,
    getPlayedGames: async (...args: unknown[]) => {
      calls.push(args);
      return {
        titles: [
          game,
          { ...game, localizedName: "Beispielspiel" },
          // PSN leaves out what it does not know.
          { titleId: "CUSA00002_00", name: "Bare", category: "unknown" },
        ],
        nextOffset: 3,
        previousOffset: 0,
        totalItemCount: 9,
      };
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_played_games");

  try {
    const { data } = await tool.call({});
    assert.deepEqual(calls, [["me", 50, 0]]);
    const summary = {
      titleId: "PPSA00001_00",
      name: "Example Game",
      category: "ps5_native_game",
      service: "ps_plus",
      conceptId: 10000001,
      genres: ["ACTION", "ADVENTURE"],
      imageUrl: "https://example.test/icon.png",
      playCount: 3,
      playDuration: "PT12H30M",
      firstPlayedDateTime: "2026-01-02T10:00:00.000000Z",
      lastPlayedDateTime: "2026-02-03T20:00:00.000000Z",
    };
    assert.deepEqual(data, {
      titles: [
        summary,
        // A name is repeated only when the account's language has its own.
        { ...summary, localizedName: "Beispielspiel" },
        { titleId: "CUSA00002_00", name: "Bare", category: "unknown" },
      ],
      nextOffset: 3,
      previousOffset: 0,
      totalItemCount: 9,
    });
  } finally {
    await tool.close();
  }
});

test("played-games tool ranks by play time only when asked", async () => {
  const calls: string[] = [];
  const titles = ["PT1H", "PT3H", "PT2H"].map((playDuration, i) => ({
    titleId: `T${i}`,
    name: `Game ${i}`,
    category: "ps5_native_game",
    playDuration,
  }));
  const psn = {
    resolveAccountId: async (user: string) => user,
    getPlayedGames: async (user: string) => {
      calls.push(`page for ${user}`);
      return { titles, totalItemCount: 3 };
    },
    getAllPlayedGames: async (user: string) => {
      calls.push(`all for ${user}`);
      return titles;
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_played_games");
  const names = (data: { titles: Array<{ name: string }> }) =>
    data.titles.map(({ name }) => name);

  try {
    assert.deepEqual(names((await tool.call({})).data), [
      "Game 0",
      "Game 1",
      "Game 2",
    ]);
    const { data } = await tool.call({
      user: "Some_Player",
      sortBy: "playTime",
      limit: 2,
    });
    assert.deepEqual(names(data), ["Game 1", "Game 2"]);
    assert.equal(data.nextOffset, 2);
    assert.equal((await tool.call({ sortBy: "name" })).isError, true);
    assert.deepEqual(calls, ["page for me", "all for Some_Player"]);
  } finally {
    await tool.close();
  }
});

test("shared-games tool defaults to my 25 most recent matches and validates inputs", async () => {
  const accounts: string[] = [];
  const psn = {
    resolveAccountId: async (user: string) => user,
    getOwnAccountId: async () => "1",
    getAllPlayedGames: async (id: string) => {
      accounts.push(id);
      return Array.from({ length: 26 }, (_, i) => ({
        titleId: `T${i}`,
        name: `Game ${i}`,
        category: "ps5_native_game",
        playDuration: `PT${i + 1}H`,
        lastPlayedDateTime: new Date(Date.UTC(2026, 11, 26 - i)).toISOString(),
      }));
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_shared_games");
  try {
    const { data } = await tool.call({ otherUser: "Friend" });
    assert.equal(data.user, "me");
    assert.equal(data.otherUser, "Friend");
    assert.equal(data.sortBy, "recent");
    assert.equal(data.sharedCount, 26);
    assert.equal(data.games.length, 25);
    assert.equal(data.games[0].name, "Game 0");
    assert.equal(data.truncated, true);

    const longest = await tool.call({
      user: "Player",
      otherUser: "42",
      sortBy: "combinedPlayTime",
      limit: 1,
    });
    assert.equal(longest.data.games.length, 1);
    assert.equal(longest.data.games[0].name, "Game 25");
    assert.deepEqual(accounts.sort(), ["42", "Friend", "Player", "me"]);

    for (const invalid of [
      {},
      { otherUser: 2 },
      { otherUser: " " },
      { otherUser: "Friend", user: 1 },
      { otherUser: "Friend", sortBy: "playTime" },
      { otherUser: "Friend", limit: 0 },
      { otherUser: "Friend", limit: 1.5 },
      { otherUser: "Friend", limit: 501 },
    ]) {
      assert.equal(
        (await tool.call(invalid)).isError,
        true,
        JSON.stringify(invalid),
      );
    }
    assert.equal(accounts.length, 4, "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("shared-games tool distinguishes a private history from no shared games", async () => {
  const psn = {
    resolveAccountId: async (user: string) => user,
    getOwnAccountId: async () => "1",
    getAllPlayedGames: async (id: string) => {
      if (id === "Private") throw new PsnApiError("HTTP 403: Forbidden", 403);
      return [{ titleId: id, name: "Same", category: "ps4_game" }];
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_shared_games");
  try {
    const { data } = await tool.call({ otherUser: "Friend" });
    assert.equal(data.sharedCount, 0);
    assert.deepEqual(data.games, []);
    assert.equal(data.truncated, false);

    for (const args of [
      { otherUser: "Private" },
      { user: "Private", otherUser: "Friend" },
    ]) {
      const error = await tool.call(args);
      assert.equal(error.isError, true);
      assert.match(error.text, /Private.*HTTP 403/);
    }
  } finally {
    await tool.close();
  }
});

test("trophy-titles tool leaves out icon urls and keeps the rest", async () => {
  const title = {
    npServiceName: "trophy2",
    npCommunicationId: "NPWR00001_00",
    trophyTitleName: "Example Game",
    trophyTitlePlatform: "PS5",
    hasTrophyGroups: false,
    definedTrophies: { bronze: 10, silver: 5, gold: 2, platinum: 1 },
    progress: 40,
    earnedTrophies: { bronze: 6, silver: 1, gold: 0, platinum: 0 },
    hiddenFlag: false,
    lastUpdatedDateTime: "2026-12-01T10:00:00Z",
  };
  const psn = {
    resolveAccountId: async (user: string) => user,
    getTrophyTitles: async () => ({
      trophyTitles: [
        {
          ...title,
          trophyTitleIconUrl: "https://example.test/icon.png",
          platinumTrophyIconUrl: "https://example.test/platinum.png",
        },
      ],
      nextOffset: 1,
      totalItemCount: 2,
    }),
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_trophy_titles");

  try {
    const { data } = await tool.call({});
    assert.deepEqual(data, {
      trophyTitles: [title],
      nextOffset: 1,
      totalItemCount: 2,
    });
  } finally {
    await tool.close();
  }
});

test("tool results are JSON without whitespace between values", async () => {
  const psn = {
    resolveAccountId: async (user: string) => user,
    getTrophySummary: async () => ({
      accountId: "42",
      trophyLevel: 300,
      earnedTrophies: { bronze: 1, silver: 2, gold: 3, platinum: 4 },
    }),
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_trophy_summary");

  try {
    const { text } = await tool.call({});
    assert.equal(
      text,
      '{"accountId":"42","trophyLevel":300,' +
        '"earnedTrophies":{"bronze":1,"silver":2,"gold":3,"platinum":4}}',
    );
  } finally {
    await tool.close();
  }
});

test("recent-trophies tool looks at the authenticated account's last 7 days by default and validates inputs", async () => {
  const calls: Array<[string, number]> = [];
  const psn = {
    resolveAccountId: async (user: string) => user,
    getTrophyTitlesUpdatedSince: async (accountId: string, since: number) => {
      calls.push([accountId, since]);
      return [];
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_recent_trophies");
  const dayMs = 24 * 60 * 60 * 1000;

  try {
    const before = Date.now();
    const { data } = await tool.call({});
    const after = Date.now();
    assert.equal(calls.length, 1);
    const [accountId, since] = calls[0];
    assert.equal(accountId, "me");
    assert.ok(since >= before - 7 * dayMs && since <= after - 7 * dayMs);
    assert.deepEqual(data, {
      since: new Date(since).toISOString(),
      earnedCount: 0,
      earnedTrophies: { bronze: 0, silver: 0, gold: 0, platinum: 0 },
      games: [],
      trophies: [],
      truncated: false,
      gamesChecked: 0,
    });

    const wider = await tool.call({
      user: "Some_Player",
      days: 365,
      limit: 100,
    });
    assert.equal(wider.isError, false);
    assert.equal(calls[1][0], "Some_Player");
    assert.ok(Math.abs(Date.now() - 365 * dayMs - calls[1][1]) < 60_000);

    for (const invalid of [
      { days: 0 },
      { days: 366 },
      { days: 1.5 },
      { days: "7" },
      { limit: 0 },
      { limit: 101 },
      { user: 5 },
    ]) {
      const result = await tool.call(invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
    }
    assert.equal(calls.length, 2, "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("closest-platinums tool lists the authenticated account's 10 nearest by default and validates inputs", async () => {
  const accounts: string[] = [];
  let reads = 0;
  const psn = {
    resolveAccountId: async (user: string) => user,
    getAllTrophyTitles: async (accountId: string) => {
      accounts.push(accountId);
      return Array.from({ length: 12 }, (_, i) => ({
        npServiceName: "trophy2",
        npCommunicationId: `NPWR${i}`,
        trophyTitleName: `Game ${i}`,
        trophyTitlePlatform: "PS5",
        hasTrophyGroups: false,
        definedTrophies: { bronze: 20, silver: 0, gold: 0, platinum: 1 },
        earnedTrophies: { bronze: i + 1, silver: 0, gold: 0, platinum: 0 },
        progress: 5 * i,
        lastUpdatedDateTime: "2026-12-01T10:00:00Z",
      }));
    },
    getAllEarnedTrophies: async (_: string, npCommunicationId: string) => {
      reads++;
      const earned = Number(npCommunicationId.slice(4)) + 1;
      return {
        trophies: Array.from({ length: 21 }, (_, trophyId) => ({
          trophyId,
          trophyHidden: false,
          trophyType: trophyId === 0 ? "platinum" : "bronze",
          earned: trophyId > 0 && trophyId <= earned,
          trophyEarnedRate: "20.0",
        })),
      };
    },
    getAllTitleTrophies: async () => ({ trophies: [] }),
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_closest_platinums");

  try {
    const { data } = await tool.call({});
    assert.deepEqual(accounts, ["me"]);
    assert.equal(data.sortBy, "remaining");
    assert.equal(data.unfinishedCount, 12);
    assert.equal(data.games.length, 10);
    assert.equal(data.games[0].trophyTitleName, "Game 11");
    assert.equal(data.games[0].trophiesLeft, 8);
    assert.equal(data.truncated, true);
    assert.equal(reads, 10);

    const easiest = await tool.call({
      user: "Some_Player",
      sortBy: "rarity",
      limit: 50,
    });
    assert.equal(easiest.isError, false);
    assert.equal(accounts[1], "Some_Player");
    assert.equal(easiest.data.games.length, 12);
    assert.equal(easiest.data.truncated, false);

    for (const invalid of [
      { sortBy: "progress" },
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      { user: 5 },
    ]) {
      const result = await tool.call(invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
    }
    assert.equal(accounts.length, 2, "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("compare-trophies tool compares the authenticated account with another user and validates inputs", async () => {
  const calls: unknown[][] = [];
  const trophy = { trophyId: 1, trophyHidden: false, trophyType: "gold" };
  const list = (trophies: object[]) => ({
    trophySetVersion: "01.00",
    hasTrophyGroups: false,
    trophies,
    totalItemCount: trophies.length,
  });
  const psn = {
    resolveAccountId: async (user: string) => {
      calls.push(["resolveAccountId", user]);
      return user;
    },
    getOwnAccountId: async () => "1",
    getTrophyGroups: async () => ({
      trophyTitleName: "Example Game",
      trophyTitlePlatform: "PS5",
      trophyGroups: [],
    }),
    getAllTitleTrophies: async (...args: unknown[]) => {
      calls.push(["getAllTitleTrophies", ...args]);
      return list([{ ...trophy, trophyName: "Champion" }]);
    },
    getAllEarnedTrophies: async (accountId: string) =>
      list([
        accountId === "me"
          ? { ...trophy, earned: true, earnedDateTime: "2026-12-01T10:00:00Z" }
          : { ...trophy, earned: false },
      ]),
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_compare_trophies");
  const game = { npCommunicationId: "NPWR00001_00", npServiceName: "trophy2" };

  try {
    const { data } = await tool.call({ otherUser: "Friend", ...game });
    assert.deepEqual(calls, [
      ["resolveAccountId", "me"],
      ["resolveAccountId", "Friend"],
      // The whole trophy list by default.
      ["getAllTitleTrophies", "NPWR00001_00", "trophy2", "all"],
    ]);
    assert.deepEqual(data, {
      npCommunicationId: "NPWR00001_00",
      npServiceName: "trophy2",
      trophyTitleName: "Example Game",
      trophyTitlePlatform: "PS5",
      trophyCount: 1,
      user: {
        user: "me",
        earnedCount: 1,
        earnedTrophies: { bronze: 0, silver: 0, gold: 1, platinum: 0 },
      },
      otherUser: {
        user: "Friend",
        earnedCount: 0,
        earnedTrophies: { bronze: 0, silver: 0, gold: 0, platinum: 0 },
      },
      earnedByBothCount: 0,
      earnedByNeitherCount: 0,
      earnedOnlyByUser: [
        {
          trophyId: 1,
          trophyHidden: false,
          trophyType: "gold",
          trophyName: "Champion",
          earnedDateTime: "2026-12-01T10:00:00Z",
        },
      ],
      earnedOnlyByOtherUser: [],
    });

    calls.length = 0;
    const noGame = await tool.call({ otherUser: "Friend" });
    assert.equal(noGame.isError, true);
    assert.match(noGame.text, /Pass a titleId/);
    for (const invalid of [
      {},
      game,
      { otherUser: 5, ...game },
      { otherUser: "Friend", ...game, npServiceName: "trophy3" },
      { otherUser: "Friend", ...game, trophyGroupId: 1 },
    ]) {
      const result = await tool.call(invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
    }
    assert.deepEqual(calls, [], "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("backlog tool lists the newest 25 unplayed games unrated unless asked otherwise", async () => {
  let reads = 0;
  const rated: string[] = [];
  const psn = {
    getAllPurchasedGames: async () => {
      reads++;
      return Array.from({ length: 30 }, (_, i) => ({
        titleId: `PPSA${i}`,
        name: `Game ${i}`,
        platform: i % 2 ? "PS4" : "PS5",
        productId: `P${i}`,
        entitlementId: `E${i}`,
        membership: i % 3 ? "NONE" : "PS_PLUS",
      }));
    },
    getAllPlayedGames: async () => [{ titleId: "PPSA0", name: "Game 0" }],
    getAllTrophyTitles: async () => [],
    getProductRating: async (productId: string) => {
      rated.push(productId);
      return {
        averageRating: 4,
        totalRatingsCount: Number(productId.slice(1)),
      };
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_backlog");

  try {
    const { data } = await tool.call({});
    assert.equal(data.sortBy, "newest");
    assert.equal(data.unplayedCount, 29);
    assert.equal(data.games.length, 25);
    assert.equal(data.games[0].name, "Game 1");
    assert.equal(data.truncated, true);
    assert.deepEqual(rated, []);

    const best = await tool.call({
      sortBy: "rating",
      platform: ["ps5"],
      membership: "PS_PLUS",
      limit: 2,
    });
    assert.deepEqual(
      best.data.games.map(({ name }: { name: string }) => name),
      ["Game 24", "Game 18"],
    );
    assert.deepEqual(rated.sort(), ["P12", "P18", "P24", "P6"]);

    for (const invalid of [
      { sortBy: "price" },
      { platform: [] },
      { platform: ["ps3"] },
      { membership: "EA_PLAY" },
      { limit: 0 },
      { limit: 501 },
    ]) {
      const result = await tool.call(invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
    }
    assert.equal(reads, 2, "invalid input must not call PSN");
  } finally {
    await tool.close();
  }
});

test("wishlist tool lists the whole wishlist unless asked for what is on sale", async () => {
  let reads = 0;
  const item = (id: string, discountText: string | null) => ({
    __typename: "Product",
    id,
    name: `Game ${id}`,
    platforms: ["PS5"],
    price: {
      basePrice: "$59.99",
      discountedPrice: discountText ? "$29.99" : "$59.99",
      discountText,
      isFree: false,
      isTiedToSubscription: false,
      serviceBranding: ["NONE"],
    },
  });
  const psn = {
    getWishlist: async () => {
      reads++;
      return [item("FULL", null), item("SALE", "-50%")];
    },
  } as unknown as PsnApi;
  const tool = await serveTool(psn, "psn_get_wishlist");

  try {
    const all = await tool.call({});
    assert.deepEqual(all.data, {
      totalItemCount: 2,
      onSaleCount: 1,
      items: [
        {
          productId: "FULL",
          name: "Game FULL",
          platforms: ["PS5"],
          price: {
            basePrice: "$59.99",
            discountedPrice: "$59.99",
            isFree: false,
            isTiedToSubscription: false,
          },
        },
        {
          productId: "SALE",
          name: "Game SALE",
          platforms: ["PS5"],
          price: {
            basePrice: "$59.99",
            discountedPrice: "$29.99",
            discountText: "-50%",
            isFree: false,
            isTiedToSubscription: false,
          },
        },
      ],
    });

    const onSale = await tool.call({ onSaleOnly: true });
    assert.deepEqual(
      onSale.data.items.map((entry: { productId: string }) => entry.productId),
      ["SALE"],
    );
    assert.equal(onSale.data.totalItemCount, 2);

    assert.equal((await tool.call({ onSaleOnly: "yes" })).isError, true);
    assert.equal(reads, 2, "invalid input must not call PSN");
  } finally {
    await tool.close();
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
    assert.equal(discovery.instructions, SERVER_INSTRUCTIONS);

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

test("server instructions refer only to tools that exist", () => {
  const named: string[] = SERVER_INSTRUCTIONS.match(/psn_[a-z_]+/g) ?? [];
  assert.ok(named.includes("psn_find_game"));
  for (const name of named) {
    assert.ok(EXPECTED_TOOLS.includes(name), `unknown tool ${name}`);
  }
});

test("every tool is annotated, and only the login steps are not read-only", async () => {
  const transport = new TestTransport();
  const handle = serveStdio(() => buildTestServer(), { transport });

  try {
    await transport.started;
    const { tools } = resultOf(
      await transport.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "hints-test", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      } as JSONRPCMessage),
    ) as {
      tools: Array<{
        name: string;
        annotations?: {
          readOnlyHint?: boolean;
          destructiveHint?: boolean;
          openWorldHint?: boolean;
        };
      }>;
    };

    for (const { name, annotations } of tools) {
      assert.ok(annotations, `${name} has no annotations`);
      const isLoginStep = LOGIN_STEP_TOOLS.includes(name);
      assert.equal(annotations.readOnlyHint, !isLoginStep, name);
      // A tool that writes is taken as destructive unless it says otherwise.
      if (isLoginStep) assert.equal(annotations.destructiveHint, false, name);
      assert.equal(typeof annotations.openWorldHint, "boolean", name);
    }
    assert.deepEqual(
      tools
        .filter(({ annotations }) => annotations?.openWorldHint === false)
        .map(({ name }) => name),
      ["psn_auth_status", "psn_cancel_login"],
    );
  } finally {
    await handle.close();
  }
});
