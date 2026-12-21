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
import type {
  BasicPresence,
  GameTrophyTitle,
  Trophy,
  TrophyCounts,
  TrophyTitle,
} from "./psn/types.js";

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

/**
 * A game name reduced to lowercase words for matching, without accents,
 * trademark signs, or punctuation: "Marvel’s Spider-Man™ 2" becomes
 * "marvels spider man 2".
 */
function normalizeGameName(name: string): string {
  return (
    name
      // Removed first: compatibility normalization spells "™" out as "TM".
      .replace(/[™℠®©]/g, " ")
      .replace(/&/g, " and ")
      .normalize("NFKD")
      .toLowerCase()
      // Accents, and apostrophes so that "Marvel's" stays one word.
      .replace(/[\p{M}'’‘`]/gu, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
  );
}

interface GameQuery {
  /** The normalized query, e.g. "spider man 2". */
  words: string;
  tokens: string[];
  /** The query without spaces, so "spiderman" finds "Spider-Man". */
  squashed: string;
}

/**
 * How well a name matches a query; lower is better, undefined is no match.
 * 0: the name is the query. 1: the name contains it as a phrase. 2: the name
 * contains each of its words somewhere.
 */
function matchRank(
  name: string | undefined,
  query: GameQuery,
): number | undefined {
  if (!name) return undefined;
  const words = normalizeGameName(name);
  const squashed = words.replaceAll(" ", "");
  if (squashed === query.squashed) return 0;
  if (` ${words} `.includes(` ${query.words} `)) return 1;
  if (
    query.tokens.every((token) => words.includes(token)) ||
    squashed.includes(query.squashed)
  ) {
    return 2;
  }
  return undefined;
}

/** The best rank among several names for one game; undefined if none match. */
function bestRank(
  names: ReadonlyArray<string | undefined>,
  query: GameQuery,
): number | undefined {
  const ranks = names
    .map((name) => matchRank(name, query))
    .filter((rank) => rank !== undefined);
  return ranks.length > 0 ? Math.min(...ranks) : undefined;
}

function timestamp(dateTime: string | undefined): number {
  const time = Date.parse(dateTime ?? "");
  return Number.isNaN(time) ? 0 : time;
}

/** Drops properties PSN did not report, so absent fields stay absent. */
function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, property]) => property !== undefined),
  ) as T;
}

/** The ids the trophy tools take for a trophy set, with the user's progress. */
function trophySetSummary(set: TrophyTitle | GameTrophyTitle) {
  return withoutUndefined({
    npCommunicationId: set.npCommunicationId,
    npServiceName: set.npServiceName,
    trophyTitleName: set.trophyTitleName,
    trophyTitlePlatform:
      "trophyTitlePlatform" in set ? set.trophyTitlePlatform : undefined,
    progress: set.progress,
    earnedTrophies: set.earnedTrophies,
    definedTrophies: set.definedTrophies,
    lastUpdatedDateTime: set.lastUpdatedDateTime,
  });
}

function unavailable(what: string, reason: unknown): string {
  return `${what} unavailable: ${reason instanceof Error ? reason.message : String(reason)}`;
}

export interface FindGamesOptions {
  query: string;
  limit: number;
}

/** A game found by name: play history fields, trophy sets, or both. */
export interface FoundGame {
  name: string;
  localizedName?: string;
  titleId?: string;
  category?: string;
  playDuration?: string;
  playCount?: number;
  firstPlayedDateTime?: string;
  lastPlayedDateTime?: string;
  /** Absent when PSN would not say which trophy sets the game has. */
  trophySets?: ReturnType<typeof trophySetSummary>[];
}

export interface FindGamesResult {
  query: string;
  games: FoundGame[];
  /** Whether more games matched than `limit` allowed. */
  truncated: boolean;
  /** Entries searched in each list; absent for a list that could not be read. */
  playedGamesChecked?: number;
  trophyTitlesChecked?: number;
  /** Why a list could not be read, when one could not. */
  playedGamesError?: string;
  trophyTitlesError?: string;
}

interface GameMatch {
  rank: number;
  lastActive: number;
  game: FoundGame;
}

/** Best match first, then the most recently played. */
function byRelevance(a: GameMatch, b: GameMatch): number {
  return (
    a.rank - b.rank ||
    b.lastActive - a.lastActive ||
    a.game.name.localeCompare(b.game.name)
  );
}

type FindGamesApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getAllPlayedGames"
  | "getAllTrophyTitles"
  | "getTrophySetsByTitleId"
>;

/**
 * Finds a user's games by name across their play history and trophy list, so
 * a caller with only a name gets the ids the game-specific tools take.
 *
 * A played game carries its title id and play time, joined to its trophy sets
 * through PSN's own title id lookup. A trophy set no returned played game
 * maps to is listed on its own: a PS3 or Vita game, or one whose play history
 * entry is hidden or named differently. Either list may be private; the other
 * is still searched, and the failure is reported alongside the matches.
 */
export async function findGames(
  psn: FindGamesApi,
  user: string,
  { query, limit }: FindGamesOptions,
): Promise<FindGamesResult> {
  const words = normalizeGameName(query);
  if (!words) {
    throw new Error("query must contain at least one letter or digit.");
  }
  const wanted: GameQuery = {
    words,
    tokens: words.split(" "),
    squashed: words.replaceAll(" ", ""),
  };

  const accountId = await psn.resolveAccountId(user);
  const [played, trophyTitles] = await Promise.allSettled([
    psn.getAllPlayedGames(accountId),
    psn.getAllTrophyTitles(accountId),
  ]);
  if (played.status === "rejected" && trophyTitles.status === "rejected") {
    throw played.reason;
  }
  const playedGames = played.status === "fulfilled" ? played.value : [];
  const trophySets =
    trophyTitles.status === "fulfilled" ? trophyTitles.value : [];

  const playedMatches = playedGames
    .flatMap((game) => {
      const rank = bestRank([game.name, game.localizedName], wanted);
      if (rank === undefined) return [];
      const lastActive = timestamp(game.lastPlayedDateTime);
      return [{ rank, lastActive, game }];
    })
    .sort(byRelevance)
    // Each played game returned costs a share of a trophy set lookup.
    .slice(0, limit + 1);
  const morePlayedMatches = playedMatches.length > limit;
  if (morePlayedMatches) playedMatches.pop();

  // With the trophy list unreadable, looking up each game's trophy sets would
  // most likely fail the same way, at a request per game.
  const setsByTitleId =
    trophyTitles.status === "fulfilled"
      ? await psn.getTrophySetsByTitleId(accountId, [
          ...new Set(playedMatches.map(({ game }) => game.titleId)),
        ])
      : new Map<string, GameTrophyTitle[]>();
  // The trophy list reports a set's platform; the title id lookup does not.
  const listedSets = new Map(
    trophySets.map((set) => [set.npCommunicationId, set]),
  );
  const joinedSetIds = new Set<string>();

  const matches = playedMatches.map(({ rank, lastActive, game }): GameMatch => {
    const sets = setsByTitleId
      .get(game.titleId)
      ?.map((set) => listedSets.get(set.npCommunicationId) ?? set);
    for (const set of sets ?? []) joinedSetIds.add(set.npCommunicationId);
    const setNames = (sets ?? []).map((set) => set.trophyTitleName);
    return {
      rank: Math.min(rank, bestRank(setNames, wanted) ?? rank),
      lastActive: Math.max(
        lastActive,
        ...(sets ?? []).map((set) => timestamp(set.lastUpdatedDateTime)),
      ),
      game: withoutUndefined({
        name: game.name,
        localizedName:
          game.localizedName === game.name ? undefined : game.localizedName,
        titleId: game.titleId,
        category: game.category,
        playDuration: game.playDuration,
        playCount: game.playCount,
        firstPlayedDateTime: game.firstPlayedDateTime,
        lastPlayedDateTime: game.lastPlayedDateTime,
        trophySets: sets?.map(trophySetSummary),
      }),
    };
  });

  for (const set of trophySets) {
    if (joinedSetIds.has(set.npCommunicationId)) continue;
    const rank = matchRank(set.trophyTitleName, wanted);
    if (rank === undefined) continue;
    matches.push({
      rank,
      lastActive: timestamp(set.lastUpdatedDateTime),
      game: { name: set.trophyTitleName, trophySets: [trophySetSummary(set)] },
    });
  }

  return {
    query,
    games: matches
      .sort(byRelevance)
      .slice(0, limit)
      .map(({ game }) => game),
    truncated: morePlayedMatches || matches.length > limit,
    ...(played.status === "fulfilled"
      ? { playedGamesChecked: playedGames.length }
      : { playedGamesError: unavailable("Play history", played.reason) }),
    ...(trophyTitles.status === "fulfilled"
      ? { trophyTitlesChecked: trophySets.length }
      : {
          trophyTitlesError: unavailable("Trophy list", trophyTitles.reason),
        }),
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
      "Use the npServiceName reported by psn_find_game or psn_get_trophy_titles.",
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
      inputSchema: z.object({ user: userParam.default("me") }),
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
    "psn_find_game",
    {
      title: "Find a game by name",
      description:
        "Find a game in a user's play history and trophy list by name, in one " +
        "call. Each match carries the ids the game-specific tools take - its " +
        "titleId, and the npCommunicationId and npServiceName of each of its " +
        "trophy sets - along with play time and trophy progress. Prefer this over " +
        "paging through psn_get_played_games or psn_get_trophy_titles to look a " +
        "game up. Matching ignores case, accents, and punctuation, and needs " +
        "every word of the query to appear in the name, so try fewer words if " +
        "nothing matches. Best matches come first, then the most recently played. " +
        "It finds only games the user has played or has trophies in; " +
        "psn_search_store searches the whole store catalog.",
      inputSchema: z.object({
        user: userParam.default("me"),
        query: z
          .string()
          .min(1)
          .describe('Game name, or part of one, e.g. "astro bot".'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max games to return."),
      }),
    },
    handle(({ user, ...options }) => findGames(psn, user, options)),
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
        "groups). Get npCommunicationId and npServiceName from psn_find_game or " +
        "psn_get_trophy_titles.",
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
              "psn_find_game, psn_get_played_games, psn_get_purchased_games, " +
              "and presence (npTitleId).",
          ),
        npCommunicationId: z
          .string()
          .optional()
          .describe(
            'Trophy set id, e.g. "NPWR20188_00", from psn_find_game or ' +
              "psn_get_trophy_titles. Use instead of titleId; requires " +
              "npServiceName.",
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
