import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  beginBrowserLogin,
  cancelBrowserLogin,
  completeBrowserLogin,
  hasActiveBrowserLogin,
} from "./psn/browser-login.js";
import type { NpServiceName, PsnApi } from "./psn/api.js";
import { authenticateWithNpsso, type TokenManager } from "./psn/auth.js";
import { mapWithConcurrency } from "./psn/concurrency.js";
import { credentialsPath, saveStoredNpsso } from "./psn/credentials.js";
import { PsnApiError } from "./psn/http.js";
import { ALL_DEALS_CATEGORY_ID, type PsnStore } from "./psn/store.js";
import type { BasicPresence, Trophy, TrophyCounts } from "./psn/types.js";

/**
 * How many friend profiles to resolve at once. The friends endpoint returns
 * bare account ids, so each friend needs a profile lookup; bounding the
 * parallelism keeps a large friends list from fanning out into hundreds of
 * simultaneous PSN requests.
 */
const FRIEND_RESOLUTION_CONCURRENCY = 8;

interface ResolvedFriend {
  accountId: string;
  onlineId?: string;
  isPlus?: boolean;
}

/**
 * Resolves bare friend account ids to lightweight profiles, capping the number
 * of in-flight requests. A profile that can't be fetched (e.g. the friend's
 * privacy settings) falls back to just the account id.
 */
export async function resolveFriendProfiles(
  psn: Pick<PsnApi, "getProfile">,
  accountIds: readonly string[],
): Promise<ResolvedFriend[]> {
  return mapWithConcurrency(
    accountIds,
    FRIEND_RESOLUTION_CONCURRENCY,
    async (id) => {
      try {
        const profile = await psn.getProfile(id);
        return {
          accountId: id,
          onlineId: profile.onlineId,
          isPlus: profile.isPlus,
        };
      } catch {
        return { accountId: id };
      }
    },
  );
}

/**
 * Online on a console, or reachable some other way such as the PlayStation
 * App. PSN reports an availability of "unavailable" for offline friends.
 */
function isOnline(presence: BasicPresence | undefined): boolean {
  if (!presence) return false;
  return (
    presence.primaryPlatformInfo?.onlineStatus === "online" ||
    (presence.availability !== undefined &&
      presence.availability !== "unavailable")
  );
}

export interface FriendsPresenceOptions {
  onlineOnly: boolean;
  limit: number;
  offset: number;
}

/**
 * Presence for one page of a friends list, fetched in bulk. Profiles are
 * resolved only for the friends returned, so with `onlineOnly` an offline
 * friend costs nothing beyond its share of a presence batch.
 */
export async function getFriendsPresence(
  psn: Pick<PsnApi, "getFriends" | "getPresences" | "getProfile">,
  accountId: string,
  { onlineOnly, limit, offset }: FriendsPresenceOptions,
) {
  const page = await psn.getFriends(accountId, limit, offset);
  const presences = await psn.getPresences(page.friends);
  const online = page.friends.filter((id) => isOnline(presences.get(id)));
  const offline = page.friends.filter((id) => !isOnline(presences.get(id)));
  const profiles = await resolveFriendProfiles(
    psn,
    onlineOnly ? online : [...online, ...offline],
  );

  return {
    totalItemCount: page.totalItemCount,
    nextOffset: page.nextOffset,
    checkedCount: page.friends.length,
    onlineCount: online.length,
    presenceUnavailableCount: page.friends.filter((id) => !presences.has(id))
      .length,
    friends: profiles.map((profile) => {
      const { accountId: _, ...presence } =
        presences.get(profile.accountId) ?? {};
      return { ...profile, ...presence };
    }),
  };
}

export interface TrophyProgressOptions {
  /** A game title id; ignored when `npCommunicationId` names the trophy set. */
  titleId?: string;
  npCommunicationId?: string;
  npServiceName?: NpServiceName;
  status: "unearned" | "earned" | "all";
  trophyGroupId: string;
}

type TrophyProgressApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getGameTrophyTitles"
  | "getTrophyGroups"
  | "getAllTitleTrophies"
  | "getAllEarnedTrophies"
>;

/** How the caller identified the game, checked before any PSN request. */
function gameReference({
  titleId,
  npCommunicationId,
  npServiceName,
}: TrophyProgressOptions) {
  if (npCommunicationId) {
    if (!npServiceName) {
      throw new Error(
        "npServiceName is required with npCommunicationId. " +
          "psn_get_trophy_titles reports it for each game.",
      );
    }
    return { trophySet: { npCommunicationId, npServiceName } };
  }
  if (!titleId) {
    throw new Error(
      "Pass a titleId, or an npCommunicationId with its npServiceName.",
    );
  }
  return { titleId };
}

/** Looks up the single trophy set a game title id maps to for an account. */
async function trophySetForGame(
  psn: Pick<PsnApi, "getGameTrophyTitles">,
  accountId: string,
  titleId: string,
) {
  const response = await psn.getGameTrophyTitles(accountId, [titleId]);
  const sets = (response.titles ?? []).flatMap(
    (title) => title.trophyTitles ?? [],
  );
  if (sets.length === 0) {
    throw new Error(
      `No trophy set found for title id "${titleId}". The game may have no ` +
        "trophies, or this account may not have played it. " +
        "psn_get_trophy_titles lists the games an account has trophies in.",
    );
  }
  if (sets.length > 1) {
    throw new Error(
      `Title id "${titleId}" has ${sets.length} trophy sets. Call again with ` +
        "the npCommunicationId and npServiceName of one of them: " +
        sets
          .map(
            (set) =>
              `${set.trophyTitleName} (${set.npCommunicationId}, ${set.npServiceName})`,
          )
          .join("; "),
    );
  }
  return sets[0];
}

function countByType(trophies: readonly Trophy[]): TrophyCounts {
  const counts: TrophyCounts = { bronze: 0, silver: 0, gold: 0, platinum: 0 };
  for (const { trophyType } of trophies) {
    if (trophyType in counts) counts[trophyType]++;
  }
  return counts;
}

/** Share of players who earned a trophy; -1 when PSN does not report one. */
function earnedRate(trophy: Trophy): number {
  const rate = Number.parseFloat(trophy.trophyEarnedRate ?? "");
  return Number.isNaN(rate) ? -1 : rate;
}

/**
 * A user's progress through one game's trophies: each trophy's definition
 * merged with whether the user earned it, plus counts overall and per group.
 * The counts cover every trophy in the requested group, whatever `status`
 * narrows the returned list to.
 */
export async function getTrophyProgress(
  psn: TrophyProgressApi,
  user: string,
  options: TrophyProgressOptions,
) {
  const game = gameReference(options);
  const accountId = await psn.resolveAccountId(user);
  const { npCommunicationId, npServiceName } =
    game.trophySet ?? (await trophySetForGame(psn, accountId, game.titleId));

  const { status, trophyGroupId } = options;
  const [title, definitions, states] = await Promise.all([
    psn.getTrophyGroups(npCommunicationId, npServiceName),
    psn.getAllTitleTrophies(npCommunicationId, npServiceName, trophyGroupId),
    psn
      .getAllEarnedTrophies(
        accountId,
        npCommunicationId,
        npServiceName,
        trophyGroupId,
      )
      .catch((error: unknown) => {
        // PSN answers 404 when the user has no record in an existing trophy
        // set. A set that does not exist fails the two requests above instead.
        if (error instanceof PsnApiError && error.status === 404) return null;
        throw error;
      }),
  ]);
  if (!states) {
    throw new Error(
      `PSN has no trophy record for this user in "${title.trophyTitleName}" ` +
        `(${npCommunicationId}): they have not played it, or have hidden it ` +
        "from their trophy list. psn_get_title_trophies lists its trophies.",
    );
  }

  const stateById = new Map(states.trophies.map((t) => [t.trophyId, t]));
  const all = definitions.trophies.map((definition) => {
    const state = stateById.get(definition.trophyId);
    // Icon urls are left to psn_get_title_trophies to keep this list compact.
    const { trophyIconUrl: _, ...trophy } = {
      ...definition,
      ...state,
      earned: state?.earned ?? false,
    };
    return trophy;
  });
  const earned = all.filter((trophy) => trophy.earned);
  const unearned = all.filter((trophy) => !trophy.earned);

  const groupNames = new Map(
    (title.trophyGroups ?? []).map((g) => [g.trophyGroupId, g.trophyGroupName]),
  );
  const groups = new Map<
    string,
    {
      trophyGroupId: string;
      trophyGroupName?: string;
      earnedCount: number;
      trophyCount: number;
    }
  >();
  for (const trophy of all) {
    const id = trophy.trophyGroupId ?? "default";
    const group = groups.get(id) ?? {
      trophyGroupId: id,
      trophyGroupName: groupNames.get(id),
      earnedCount: 0,
      trophyCount: 0,
    };
    group.trophyCount++;
    if (trophy.earned) group.earnedCount++;
    groups.set(id, group);
  }

  const trophies =
    status === "all"
      ? all
      : status === "earned"
        ? // Most recently earned first.
          earned.sort((a, b) =>
            (b.earnedDateTime ?? "").localeCompare(a.earnedDateTime ?? ""),
          )
        : // Most commonly earned first: usually the easiest to get next.
          unearned.sort((a, b) => earnedRate(b) - earnedRate(a));

  return {
    npCommunicationId,
    npServiceName,
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    earnedCount: earned.length,
    trophyCount: all.length,
    earnedTrophies: countByType(earned),
    definedTrophies: countByType(all),
    trophyGroups: [...groups.values()],
    status,
    trophies,
  };
}

const userParam = z
  .string()
  .describe(
    'PSN user: "me" for the authenticated account, a PSN online id (username), or a numeric account id.',
  );

const npServiceNameParam = z
  .enum(["trophy", "trophy2"])
  .describe(
    'Trophy service: "trophy2" for PS5/PS VR2 titles, "trophy" for PS4 and earlier. ' +
      "Use the npServiceName reported by psn_get_trophy_titles.",
  );

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Wraps a handler so PSN/auth failures surface as MCP tool errors, not crashes. */
function handle<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return jsonResult(await fn(args));
    } catch (error) {
      return errorResult(error);
    }
  };
}

export function registerTools(
  server: McpServer,
  psn: PsnApi,
  store: PsnStore,
  tokens: TokenManager,
): void {
  server.registerTool(
    "psn_auth_status",
    {
      title: "Get PSN auth status",
      description:
        "Check whether this MCP server has PSN account credentials configured.",
      inputSchema: z.object({}),
    },
    handle(async () => ({
      configured: tokens.hasNpsso(),
      loginInProgress: hasActiveBrowserLogin(),
      credentialsPath: credentialsPath(),
    })),
  );

  server.registerTool(
    "psn_begin_login",
    {
      title: "Begin PSN login",
      description:
        "Open a temporary browser profile for PlayStation login. After signing in, " +
        "call psn_complete_login to capture the NPSSO token automatically.",
      inputSchema: z.object({}),
    },
    handle(() => beginBrowserLogin()),
  );

  server.registerTool(
    "psn_complete_login",
    {
      title: "Complete PSN login",
      description:
        "Capture the NPSSO token from the browser opened by psn_begin_login, verify it, " +
        "and save it for future MCP server starts.",
      inputSchema: z.object({}),
    },
    handle(async () => {
      const { npsso } = await completeBrowserLogin();
      await authenticateWithNpsso(npsso);
      tokens.setNpsso(npsso);
      const savedTo = await saveStoredNpsso(npsso);
      return {
        authenticated: true,
        savedTo,
        message:
          "PSN login completed. Account tools can now use the authenticated account.",
      };
    }),
  );

  server.registerTool(
    "psn_cancel_login",
    {
      title: "Cancel PSN login",
      description:
        "Close the temporary browser profile opened by psn_begin_login without saving credentials.",
      inputSchema: z.object({}),
    },
    handle(async () => {
      await cancelBrowserLogin();
      return { cancelled: true };
    }),
  );

  server.registerTool(
    "psn_get_profile",
    {
      title: "Get PSN profile",
      description:
        "Get a PlayStation Network user's profile: online id, about-me, avatars, " +
        "languages, and PS Plus / verification status.",
      inputSchema: z.object({ user: userParam }),
    },
    handle(async ({ user }) =>
      psn.getProfile(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_search_players",
    {
      title: "Search PSN players",
      description:
        "Search PlayStation Network for players by name. Returns matching online ids, " +
        "account ids, and avatars. Useful for finding a user's account id.",
      inputSchema: z.object({
        query: z.string().describe("Name or online id to search for."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Max results."),
      }),
    },
    handle(async ({ query, limit }) => {
      const res = await psn.searchPlayers(query, limit);
      const results = res.domainResponses[0]?.results ?? [];
      return results
        .map((r) => r.socialMetadata)
        .filter(Boolean)
        .map((m) => ({
          onlineId: m!.onlineId,
          accountId: m!.accountId,
          verifiedUserName: m!.verifiedUserName || undefined,
          avatarUrl: m!.avatarUrl,
          isPsPlus: m!.isPsPlus,
        }));
    }),
  );

  server.registerTool(
    "psn_get_friends",
    {
      title: "Get PSN friends",
      description:
        "List a user's PSN friends with their profiles. Friends lists other than your " +
        "own are only visible if that user's privacy settings allow it.",
      inputSchema: z.object({
        user: userParam.default("me"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(50)
          .describe("Max friends to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, limit, offset }) => {
      const accountId = await psn.resolveAccountId(user);
      const friends = await psn.getFriends(accountId, limit, offset);
      // The friends endpoint returns bare account ids; resolve them to profiles.
      const profiles = await resolveFriendProfiles(psn, friends.friends);
      return {
        totalItemCount: friends.totalItemCount,
        nextOffset: friends.nextOffset,
        friends: profiles,
      };
    }),
  );

  server.registerTool(
    "psn_get_presence",
    {
      title: "Get PSN presence",
      description:
        "Get a user's current online status: whether they are online, on which " +
        "platform (PS5/PS4), what game they are playing, and when they were last online.",
      inputSchema: z.object({ user: userParam.default("me") }),
    },
    handle(async ({ user }) =>
      psn.getBasicPresence(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_get_friends_presence",
    {
      title: "Get PSN friends' presence",
      description:
        "See which of a user's PSN friends are online right now, on which platform, " +
        "and what they are playing, in one call. Prefer this over calling " +
        "psn_get_presence for each friend. Friends lists other than your own are " +
        "only visible if that user's privacy settings allow it.",
      inputSchema: z.object({
        user: userParam.default("me"),
        onlineOnly: z
          .boolean()
          .default(true)
          .describe(
            "Return only friends who are online. Set false to return every friend " +
              "checked, online first, with last-online dates; that looks up a profile " +
              "per friend, so pass a smaller limit.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(500)
          .describe(
            "Max friends to check, which can exceed the number returned.",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Offset into the friends list. Pass the returned nextOffset to check more.",
          ),
      }),
    },
    handle(async ({ user, onlineOnly, limit, offset }) =>
      getFriendsPresence(psn, await psn.resolveAccountId(user), {
        onlineOnly,
        limit,
        offset,
      }),
    ),
  );

  server.registerTool(
    "psn_get_trophy_summary",
    {
      title: "Get trophy summary",
      description:
        "Get a user's overall trophy summary: trophy level, tier, progress to next " +
        "level, and total bronze/silver/gold/platinum counts.",
      inputSchema: z.object({ user: userParam.default("me") }),
    },
    handle(async ({ user }) =>
      psn.getTrophySummary(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_get_trophy_titles",
    {
      title: "Get trophy titles",
      description:
        "List the games a user has earned trophies in, ordered by most recently " +
        "played, with per-game progress and earned counts. Returns each game's " +
        "npCommunicationId and npServiceName for use with the trophy detail tools.",
      inputSchema: z.object({
        user: userParam.default("me"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(800)
          .default(50)
          .describe("Max titles to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, limit, offset }) =>
      psn.getTrophyTitles(await psn.resolveAccountId(user), limit, offset),
    ),
  );

  server.registerTool(
    "psn_get_title_trophies",
    {
      title: "Get a game's trophy list",
      description:
        "Get the full trophy list defined for a game (names, descriptions, types, " +
        "groups). Get npCommunicationId and npServiceName from psn_get_trophy_titles.",
      inputSchema: z.object({
        npCommunicationId: z
          .string()
          .describe('Trophy set id, e.g. "NPWR20188_00".'),
        npServiceName: npServiceNameParam,
        trophyGroupId: z
          .string()
          .default("all")
          .describe(
            'Trophy group: "all", "default" (base game), or "001", "002"... for DLC.',
          ),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    },
    handle(
      ({ npCommunicationId, npServiceName, trophyGroupId, limit, offset }) =>
        psn.getTitleTrophies(
          npCommunicationId,
          npServiceName,
          trophyGroupId,
          limit,
          offset,
        ),
    ),
  );

  server.registerTool(
    "psn_get_earned_trophies",
    {
      title: "Get a user's earned trophies for a game",
      description:
        "Get which trophies a user has earned in a specific game, including earned " +
        "timestamps and global rarity. This returns ids and earned state only; " +
        "psn_get_trophy_progress returns them merged with trophy names and descriptions.",
      inputSchema: z.object({
        user: userParam.default("me"),
        npCommunicationId: z
          .string()
          .describe('Trophy set id, e.g. "NPWR20188_00".'),
        npServiceName: npServiceNameParam,
        trophyGroupId: z.string().default("all"),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    },
    handle(
      async ({
        user,
        npCommunicationId,
        npServiceName,
        trophyGroupId,
        limit,
        offset,
      }) =>
        psn.getEarnedTrophies(
          await psn.resolveAccountId(user),
          npCommunicationId,
          npServiceName,
          trophyGroupId,
          limit,
          offset,
        ),
    ),
  );

  server.registerTool(
    "psn_get_trophy_progress",
    {
      title: "Get a user's trophy progress in a game",
      description:
        "See what a user has and hasn't earned in one game, in one call: every " +
        "trophy's name, description, type, and global rarity merged with whether " +
        "and when the user earned it, plus earned and total counts overall and per " +
        "trophy group. Returns the trophies still to earn by default, most commonly " +
        "earned first. Identify the game by titleId, or by npCommunicationId with " +
        "npServiceName. Prefer this over combining psn_get_title_trophies and " +
        "psn_get_earned_trophies; trophy icons are only in psn_get_title_trophies.",
      inputSchema: z.object({
        user: userParam.default("me"),
        titleId: z
          .string()
          .optional()
          .describe(
            'Game title id, e.g. "PPSA01325_00", as returned by ' +
              "psn_get_played_games, psn_get_purchased_games, and presence " +
              "(npTitleId).",
          ),
        npCommunicationId: z
          .string()
          .optional()
          .describe(
            'Trophy set id, e.g. "NPWR20188_00", from psn_get_trophy_titles. ' +
              "Use instead of titleId; requires npServiceName.",
          ),
        npServiceName: npServiceNameParam.optional(),
        status: z
          .enum(["unearned", "earned", "all"])
          .default("unearned")
          .describe(
            "Which trophies to list: unearned (most commonly earned first), " +
              "earned (most recently earned first), or all (in trophy list order). " +
              "The counts cover every trophy in the requested group either way.",
          ),
        trophyGroupId: z
          .string()
          .default("all")
          .describe(
            'Trophy group: "all", "default" (the base game, which is what the ' +
              'platinum requires), or "001", "002"... for add-ons.',
          ),
      }),
    },
    handle(({ user, ...options }) => getTrophyProgress(psn, user, options)),
  );

  server.registerTool(
    "psn_get_played_games",
    {
      title: "Get played games",
      description:
        "List the PS4/PS5 games a user has played, with play counts, first/last " +
        "played dates, and total play duration. Subject to the user's privacy settings.",
      inputSchema: z.object({
        user: userParam.default("me"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("Max games to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, limit, offset }) =>
      psn.getPlayedGames(await psn.resolveAccountId(user), limit, offset),
    ),
  );

  server.registerTool(
    "psn_get_purchased_games",
    {
      title: "Get purchased games",
      description:
        "List the authenticated account's digital PS4/PS5 game library, including " +
        "games never played. Returns names, artwork, platforms, product/title/entitlement " +
        "ids, and available active, downloadable, pre-order, and membership metadata. " +
        "May include free and PS Plus entitlements; this is not a payment history. " +
        "Only your own account is supported. Sorted by activation date, newest first " +
        "by default. Pass the returned nextOffset as offset to get another page. " +
        "Includes available play duration, play count, and first/last played dates " +
        "by title ID by default. Set includePlayTime to false to skip the lookup. " +
        "Missing play time does not imply zero time played.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
        platform: z
          .array(z.enum(["ps4", "ps5"]))
          .min(1)
          .max(2)
          .default(["ps4", "ps5"]),
        isActive: z
          .boolean()
          .default(true)
          .describe("Filter by active (true) or inactive (false) licenses."),
        membership: z
          .enum(["NONE", "PS_PLUS"])
          .optional()
          .describe(
            "NONE selects entitlements not from PS Plus, including free titles; " +
              "PS_PLUS selects PS Plus entitlements. Omit to include all membership types. " +
              "NONE may scan several library pages; offsets count matching entries, " +
              "and totals are returned only when the scan reaches the end.",
          ),
        sortDirection: z.enum(["asc", "desc"]).default("desc"),
        includePlayTime: z
          .boolean()
          .default(true)
          .describe(
            "Also look up play history (may require several requests). Durations are " +
              "ISO 8601 strings, e.g. PT12H30M. Lookup failures return playTimeError " +
              "alongside the purchased games.",
          ),
      }),
    },
    handle((options) => psn.getPurchasedGames(options)),
  );

  // ---- PlayStation Store (no PSN account required) -----------------------

  server.registerTool(
    "psn_get_store_deals",
    {
      title: "Get PlayStation Store deals",
      description:
        "List games currently on sale on the PlayStation Store, with base price, " +
        "sale price, and discount percentage. Set includeRatings to also fetch each " +
        "game's community star rating (0-5) and rating count - useful for ranking " +
        "deals by review score. Returns 24 items per page; pass page to paginate. " +
        "Store region comes from the PSN_STORE_LOCALE env var (default en-us).",
      inputSchema: z.object({
        page: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe("Grid page (24 deals per page)."),
        includeRatings: z
          .boolean()
          .default(false)
          .describe(
            "Also fetch each product's star rating (slower: one extra fetch per item).",
          ),
        categoryId: z
          .string()
          .default(ALL_DEALS_CATEGORY_ID)
          .describe(
            'Store category to browse; defaults to the "All deals" category.',
          ),
      }),
    },
    handle(({ page, includeRatings, categoryId }) =>
      store.getDeals(page, includeRatings, categoryId),
    ),
  );

  server.registerTool(
    "psn_get_store_product",
    {
      title: "Get PlayStation Store product",
      description:
        "Get a store product's details: current price, discount, platforms, and " +
        "community star rating with rating count and distribution. Product ids look " +
        'like "UP0006-PPSA27360_00-26STANDARDBUNDLE" and come from psn_get_store_deals ' +
        "or psn_search_store.",
      inputSchema: z.object({
        productId: z.string().describe("PlayStation Store product id."),
      }),
    },
    handle(({ productId }) => store.getProduct(productId)),
  );

  server.registerTool(
    "psn_search_store",
    {
      title: "Search the PlayStation Store",
      description:
        "Search the PlayStation Store catalog for games, bundles, and add-ons by " +
        "name. Returns product ids, current prices, and any active discounts.",
      inputSchema: z.object({
        query: z.string().describe("Game or product name to search for."),
      }),
    },
    handle(({ query }) => store.search(query)),
  );
}
