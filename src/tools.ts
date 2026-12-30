import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  beginBrowserLogin,
  cancelBrowserLogin,
  completeBrowserLogin,
  hasActiveBrowserLogin,
} from "./psn/browser-login.js";
import {
  isAccountSpecificError,
  type NpServiceName,
  type PsnApi,
} from "./psn/api.js";
import { authenticateWithNpsso, type TokenManager } from "./psn/auth.js";
import { mapWithConcurrency } from "./psn/concurrency.js";
import { credentialsPath, saveStoredNpsso } from "./psn/credentials.js";
import { PsnApiError } from "./psn/http.js";
import {
  ALL_DEALS_CATEGORY_ID,
  toStoreItem,
  type PsnStore,
  type StorePrice,
} from "./psn/store.js";
import type {
  BasicPresence,
  GameTrophyTitle,
  PlayedGame,
  ProductRating,
  PurchasedGame,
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

/** How a caller names one game: by title id, or by trophy set and service. */
interface GameReference {
  /** A game title id; ignored when `npCommunicationId` names the trophy set. */
  titleId?: string;
  npCommunicationId?: string;
  npServiceName?: NpServiceName;
}

export interface TrophyProgressOptions extends GameReference {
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
}: GameReference) {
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

/**
 * Looks up the single trophy set a game title id maps to. PSN reports it only
 * for an account that has played the game, so each account is asked in turn
 * until one has.
 */
async function trophySetForGame(
  psn: Pick<PsnApi, "getGameTrophyTitles">,
  accountIds: readonly string[],
  titleId: string,
) {
  let sets: GameTrophyTitle[] = [];
  for (const accountId of accountIds) {
    const response = await psn.getGameTrophyTitles(accountId, [titleId]);
    sets = (response.titles ?? []).flatMap((title) => title.trophyTitles ?? []);
    if (sets.length > 0) break;
  }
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
function earnedRate(trophy: Pick<Trophy, "trophyEarnedRate">): number {
  const rate = Number.parseFloat(trophy.trophyEarnedRate ?? "");
  return Number.isNaN(rate) ? -1 : rate;
}

/**
 * A user's earned state for each trophy in a set, or null when PSN has no
 * record of the user in it. PSN answers 404 for that; a set that does not
 * exist fails the requests for its name and definitions instead.
 */
function earnedStates(
  psn: Pick<PsnApi, "getAllEarnedTrophies">,
  accountId: string,
  npCommunicationId: string,
  npServiceName: NpServiceName,
  trophyGroupId: string,
) {
  return psn
    .getAllEarnedTrophies(
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    )
    .catch((error: unknown) => {
      if (error instanceof PsnApiError && error.status === 404) return null;
      throw error;
    });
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
    game.trophySet ?? (await trophySetForGame(psn, [accountId], game.titleId));

  const { status, trophyGroupId } = options;
  const [title, definitions, states] = await Promise.all([
    psn.getTrophyGroups(npCommunicationId, npServiceName),
    psn.getAllTitleTrophies(npCommunicationId, npServiceName, trophyGroupId),
    earnedStates(
      psn,
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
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

export interface CompareTrophiesOptions extends GameReference {
  trophyGroupId: string;
}

/** Whether two resolved user references name one account. */
async function isSameAccount(
  psn: Pick<PsnApi, "getOwnAccountId">,
  accountId: string,
  otherAccountId: string,
): Promise<boolean> {
  if (accountId === otherAccountId) return true;
  if (accountId !== "me" && otherAccountId !== "me") return false;
  // "me" and a numeric id are one account when the id is the caller's own.
  const ownAccountId = await psn.getOwnAccountId();
  return ownAccountId === (accountId === "me" ? otherAccountId : accountId);
}

async function resolvePlayers(
  psn: Pick<PsnApi, "resolveAccountId" | "getOwnAccountId">,
  user: string,
  otherUser: string,
) {
  const [accountId, otherAccountId] = await Promise.all([
    psn.resolveAccountId(user),
    psn.resolveAccountId(otherUser),
  ]);
  if (await isSameAccount(psn, accountId, otherAccountId)) {
    throw new Error(
      "user and otherUser are the same account. Pass two different players.",
    );
  }
  return { accountId, otherAccountId };
}

/**
 * Two users' trophies in one game: the trophies each has earned that the
 * other has not, most commonly earned first, with each user's earned counts
 * and how many trophies both or neither have.
 */
export async function compareTrophies(
  psn: TrophyProgressApi & Pick<PsnApi, "getOwnAccountId">,
  user: string,
  otherUser: string,
  options: CompareTrophiesOptions,
) {
  const game = gameReference(options);
  const { accountId, otherAccountId } = await resolvePlayers(
    psn,
    user,
    otherUser,
  );
  const { npCommunicationId, npServiceName } =
    game.trophySet ??
    (await trophySetForGame(psn, [accountId, otherAccountId], game.titleId));

  const { trophyGroupId } = options;
  const [title, definitions, states, otherStates] = await Promise.all([
    psn.getTrophyGroups(npCommunicationId, npServiceName),
    psn.getAllTitleTrophies(npCommunicationId, npServiceName, trophyGroupId),
    earnedStates(
      psn,
      accountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
    earnedStates(
      psn,
      otherAccountId,
      npCommunicationId,
      npServiceName,
      trophyGroupId,
    ),
  ]);
  if (!states || !otherStates) {
    throw new Error(
      `PSN has no trophy record for "${states ? otherUser : user}" in ` +
        `"${title.trophyTitleName}" (${npCommunicationId}): they have not ` +
        "played this version of the game, or have hidden it from their trophy " +
        "list. A game's PS4 and PS5 versions have separate trophy sets; " +
        "psn_find_game lists the ones a user has.",
    );
  }

  const earnedById = (trophies: readonly Trophy[]) =>
    new Map(
      trophies.filter((t) => t.earned).map((t) => [t.trophyId, t] as const),
    );
  const earned = earnedById(states.trophies);
  const otherEarned = earnedById(otherStates.trophies);
  const earnedBy = (by: Map<number, Trophy>) =>
    definitions.trophies.filter((trophy) => by.has(trophy.trophyId));
  const userTrophies = earnedBy(earned);
  const otherUserTrophies = earnedBy(otherEarned);

  /** What one user earned and the other did not, most commonly earned first. */
  const earnedOnlyBy = (
    trophies: readonly Trophy[],
    by: Map<number, Trophy>,
    notBy: Map<number, Trophy>,
  ) =>
    trophies
      .filter((trophy) => !notBy.has(trophy.trophyId))
      .map((definition) => {
        // Icon urls are left to psn_get_title_trophies to keep these compact.
        const {
          trophyIconUrl: _,
          earned: __,
          ...trophy
        } = { ...definition, ...by.get(definition.trophyId) };
        return trophy;
      })
      .sort((a, b) => earnedRate(b) - earnedRate(a));
  const earnedByBothCount = userTrophies.filter((trophy) =>
    otherEarned.has(trophy.trophyId),
  ).length;

  return {
    npCommunicationId,
    npServiceName,
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    trophyCount: definitions.trophies.length,
    user: {
      user,
      earnedCount: userTrophies.length,
      earnedTrophies: countByType(userTrophies),
    },
    otherUser: {
      user: otherUser,
      earnedCount: otherUserTrophies.length,
      earnedTrophies: countByType(otherUserTrophies),
    },
    earnedByBothCount,
    earnedByNeitherCount:
      definitions.trophies.length -
      userTrophies.length -
      otherUserTrophies.length +
      earnedByBothCount,
    earnedOnlyByUser: earnedOnlyBy(userTrophies, earned, otherEarned),
    earnedOnlyByOtherUser: earnedOnlyBy(otherUserTrophies, otherEarned, earned),
  };
}

function timestamp(dateTime: string | undefined): number {
  const time = Date.parse(dateTime ?? "");
  return Number.isNaN(time) ? 0 : time;
}

/** What names a trophy title and identifies it to the per-game tools. */
function trophyTitleIds(title: TrophyTitle) {
  return {
    trophyTitleName: title.trophyTitleName,
    trophyTitlePlatform: title.trophyTitlePlatform,
    npCommunicationId: title.npCommunicationId,
    npServiceName: title.npServiceName,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The most games read for one look at recent trophies. Each costs a request
 * for the user's trophies in it, and another for trophy names if any of its
 * trophies are listed.
 */
const RECENT_TROPHY_GAME_LIMIT = 50;
/** Per-game trophy requests in flight at once. */
const RECENT_TROPHY_CONCURRENCY = 6;

export interface RecentTrophiesOptions {
  days: number;
  limit: number;
}

type RecentTrophiesApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getTrophyTitlesUpdatedSince"
  | "getAllEarnedTrophies"
  | "getAllTitleTrophies"
>;

/**
 * The trophies a user earned in the last `days` days across their games,
 * newest first, counted overall and per game.
 *
 * PSN has no such list, so it is put together from the games whose trophies
 * changed in that time: the user's trophies in each, then trophy names for
 * the games the listed trophies are from. The counts cover every trophy
 * earned in the games read, whatever `limit` narrows the list to.
 */
export async function getRecentTrophies(
  psn: RecentTrophiesApi,
  user: string,
  { days, limit }: RecentTrophiesOptions,
  now = Date.now(),
) {
  const since = now - days * DAY_MS;
  const accountId = await psn.resolveAccountId(user);
  const updated = await psn.getTrophyTitlesUpdatedSince(accountId, since);
  // Most recently updated first, so any games left out are the least recent.
  const titles = updated.slice(0, RECENT_TROPHY_GAME_LIMIT);

  const earnedByTitle = await mapWithConcurrency(
    titles,
    RECENT_TROPHY_CONCURRENCY,
    async (title) => {
      try {
        const { trophies } = await psn.getAllEarnedTrophies(
          accountId,
          title.npCommunicationId,
          title.npServiceName,
        );
        return trophies.filter(
          (trophy) =>
            trophy.earned && timestamp(trophy.earnedDateTime) >= since,
        );
      } catch (error) {
        // One game PSN will not report on must not hide the others.
        if (!isAccountSpecificError(error)) throw error;
        return undefined;
      }
    },
  );
  const games = titles.flatMap((title, index) => {
    const earned = earnedByTitle[index];
    return earned?.length ? [{ title, earned }] : [];
  });
  const earned = games
    .flatMap(({ title, earned }) => earned.map((trophy) => ({ title, trophy })))
    .sort(
      (a, b) =>
        timestamp(b.trophy.earnedDateTime) - timestamp(a.trophy.earnedDateTime),
    );
  const listed = earned.slice(0, limit);

  const definitions = new Map(
    await mapWithConcurrency(
      [...new Set(listed.map(({ title }) => title))],
      RECENT_TROPHY_CONCURRENCY,
      async (title) => {
        const byId = new Map<number, Trophy>();
        try {
          const { trophies } = await psn.getAllTitleTrophies(
            title.npCommunicationId,
            title.npServiceName,
          );
          for (const trophy of trophies) byId.set(trophy.trophyId, trophy);
        } catch (error) {
          // Its trophies are still listed, without names.
          if (!isAccountSpecificError(error)) throw error;
        }
        return [title.npCommunicationId, byId] as const;
      },
    ),
  );

  const gamesUnavailable = earnedByTitle.filter(
    (trophies) => trophies === undefined,
  ).length;
  return {
    since: new Date(since).toISOString(),
    earnedCount: earned.length,
    earnedTrophies: countByType(earned.map(({ trophy }) => trophy)),
    games: games.map(({ title, earned }) => ({
      ...trophyTitleIds(title),
      earnedCount: earned.length,
      progress: title.progress,
    })),
    trophies: listed.map(({ title, trophy }) => {
      const definition: Partial<Trophy> =
        definitions.get(title.npCommunicationId)?.get(trophy.trophyId) ?? {};
      // Icon urls are left to psn_get_title_trophies to keep this list compact.
      const {
        trophyIconUrl: _,
        earned: __,
        ...merged
      } = { ...definition, ...trophy };
      return { ...merged, ...trophyTitleIds(title) };
    }),
    truncated: earned.length > limit,
    gamesChecked: titles.length,
    ...(updated.length > titles.length
      ? { gamesNotChecked: updated.length - titles.length }
      : {}),
    ...(gamesUnavailable > 0 ? { gamesUnavailable } : {}),
  };
}

/**
 * The most games read for one look at the closest platinums. Each costs a
 * request, so this keeps a very long trophy list within the time a client
 * waits for a tool.
 */
const PLATINUM_GAME_LIMIT = 200;
/** Per-game trophy requests in flight at once. */
const PLATINUM_CONCURRENCY = 6;

export interface ClosestPlatinumsOptions {
  sortBy: "remaining" | "rarity";
  limit: number;
}

type ClosestPlatinumsApi = Pick<
  PsnApi,
  | "resolveAccountId"
  | "getAllTrophyTitles"
  | "getAllEarnedTrophies"
  | "getAllTitleTrophies"
>;

function totalCount({ bronze, silver, gold, platinum }: TrophyCounts): number {
  return bronze + silver + gold + platinum;
}

/** How many trophies a user has left in a whole set, add-ons included. */
function unearnedCount(title: TrophyTitle): number {
  return totalCount(title.definedTrophies) - totalCount(title.earnedTrophies);
}

/**
 * The platinums a user is closest to: the games they have earned a trophy in
 * but not the platinum, by how many trophies it still takes or by how rare the
 * rarest of those is.
 *
 * A platinum takes only the base game's trophies, while the trophy list counts
 * add-ons too. So the base game's trophies are read for each game that could
 * make the list. `unfinishedCount` covers every such platinum, whatever
 * `limit` narrows the list to.
 */
export async function getClosestPlatinums(
  psn: ClosestPlatinumsApi,
  user: string,
  { sortBy, limit }: ClosestPlatinumsOptions,
) {
  const accountId = await psn.resolveAccountId(user);
  const unfinished = (await psn.getAllTrophyTitles(accountId))
    .filter(
      ({ definedTrophies, earnedTrophies }) =>
        definedTrophies.platinum > 0 &&
        earnedTrophies.platinum === 0 &&
        totalCount(earnedTrophies) > 0,
    )
    .sort((a, b) => unearnedCount(a) - unearnedCount(b));

  // Without add-ons the list's counts are the base game's, so those games are
  // already in order and the ones past `limit` cannot make the list. Rarity is
  // known only once a game is read.
  const ruledOut = new Set(
    sortBy === "remaining"
      ? unfinished.filter((title) => !title.hasTrophyGroups).slice(limit)
      : [],
  );
  const contenders = unfinished.filter((title) => !ruledOut.has(title));
  // Fewest left first, so any games left out are the furthest from done.
  const titles = contenders.slice(0, PLATINUM_GAME_LIMIT);

  const checked = await mapWithConcurrency(
    titles,
    PLATINUM_CONCURRENCY,
    async (title) => {
      try {
        const { trophies } = await psn.getAllEarnedTrophies(
          accountId,
          title.npCommunicationId,
          title.npServiceName,
          "default",
        );
        const platinum = trophies.find((t) => t.trophyType === "platinum");
        // Without it, these are not the trophies the platinum takes.
        if (!platinum) return undefined;
        const required = trophies.filter((t) => t !== platinum);
        const left = required
          .filter((trophy) => !trophy.earned)
          .sort((a, b) => earnedRate(a) - earnedRate(b));
        return { title, platinum, required, left };
      } catch (error) {
        // One game PSN will not report on must not hide the others.
        if (!isAccountSpecificError(error)) throw error;
        return undefined;
      }
    },
  );
  const games = checked.filter((game) => game !== undefined);
  type Game = (typeof games)[number];
  const byRemaining = (a: Game, b: Game) => a.left.length - b.left.length;
  const byRarity = (a: Game, b: Game) =>
    earnedRate(b.left[0] ?? b.platinum) - earnedRate(a.left[0] ?? a.platinum);
  games.sort(
    sortBy === "rarity"
      ? (a, b) => byRarity(a, b) || byRemaining(a, b)
      : (a, b) => byRemaining(a, b) || byRarity(a, b),
  );

  const gamesUnavailable = titles.length - games.length;
  return {
    sortBy,
    unfinishedCount: unfinished.length,
    games: await mapWithConcurrency(
      games.slice(0, limit),
      PLATINUM_CONCURRENCY,
      async ({ title, platinum, required, left }) => {
        const { platinum: _, ...trophiesLeftByType } = countByType(left);
        return {
          ...trophyTitleIds(title),
          trophiesLeft: left.length,
          trophiesRequired: required.length,
          trophiesLeftByType,
          platinumEarnedRate: platinum.trophyEarnedRate,
          ...(left.length > 0
            ? { rarestTrophyLeft: await withDefinition(psn, title, left[0]) }
            : {}),
          progress: title.progress,
          lastUpdatedDateTime: title.lastUpdatedDateTime,
        };
      },
    ),
    truncated: unfinished.length - gamesUnavailable > limit,
    gamesChecked: titles.length,
    ...(contenders.length > titles.length
      ? { gamesNotChecked: contenders.length - titles.length }
      : {}),
    ...(gamesUnavailable > 0 ? { gamesUnavailable } : {}),
  };
}

/** An unearned base-game trophy with its name, if PSN will give it. */
async function withDefinition(
  psn: Pick<PsnApi, "getAllTitleTrophies">,
  { npCommunicationId, npServiceName }: TrophyTitle,
  trophy: Trophy,
) {
  let definition: Trophy | undefined;
  try {
    const { trophies } = await psn.getAllTitleTrophies(
      npCommunicationId,
      npServiceName,
      "default",
    );
    definition = trophies.find((t) => t.trophyId === trophy.trophyId);
  } catch (error) {
    // The trophy is still listed, without its name.
    if (!isAccountSpecificError(error)) throw error;
  }
  // Icon urls are left to psn_get_title_trophies to keep this list compact.
  const {
    trophyIconUrl: _,
    earned: __,
    ...merged
  } = { ...definition, ...trophy };
  return merged;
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

/** Drops properties PSN did not report, so absent fields stay absent. */
function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, property]) => property !== undefined),
  ) as T;
}

/**
 * A play history entry without the bulk PSN sends with it. Its store artwork,
 * given twice, and its name in every language are over 90% of an entry.
 */
function playedGameSummary({ concept, ...game }: PlayedGame) {
  return withoutUndefined({
    titleId: game.titleId,
    name: game.name,
    localizedName:
      game.localizedName === game.name ? undefined : game.localizedName,
    category: game.category,
    service: game.service,
    conceptId: concept?.id,
    genres: concept?.genres,
    imageUrl: game.imageUrl,
    playCount: game.playCount,
    playDuration: game.playDuration,
    firstPlayedDateTime: game.firstPlayedDateTime,
    lastPlayedDateTime: game.lastPlayedDateTime,
  });
}

/** The seconds in a play time such as "PT86H44M15S"; 0 for a missing one. */
function playSeconds({ playDuration }: PlayedGame): number {
  const [, days, hours, minutes, seconds] =
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(
      playDuration ?? "",
    ) ?? [];
  const number = (part: string | undefined) => Number(part ?? 0);
  return (
    ((number(days) * 24 + number(hours)) * 60 + number(minutes)) * 60 +
    number(seconds)
  );
}

/** A play time the way PSN writes one: no days, and no parts that are zero. */
function toPlayDuration(totalSeconds: number): string {
  const total = Math.round(totalSeconds);
  const parts = [
    [Math.floor(total / 3600), "H"],
    [Math.floor(total / 60) % 60, "M"],
    [total % 60, "S"],
  ] as const;
  const written = parts.filter(([n]) => n > 0).map(([n, unit]) => n + unit);
  return `PT${written.join("") || "0S"}`;
}

function totalPlaySeconds(versions: readonly PlayedGame[]) {
  return versions.reduce((sum, v) => sum + playSeconds(v), 0);
}

/** PSN writes every date in one format, in UTC, so they sort as text. */
function lastPlayed(versions: readonly PlayedGame[]) {
  return versions
    .map((v) => v.lastPlayedDateTime)
    .filter((date) => date !== undefined)
    .sort()
    .at(-1);
}

/**
 * One game from its versions in a play history, the longest played first. With
 * several, that one stands for the game, and the play times are for all.
 */
function combinedGameSummary(versions: readonly PlayedGame[]) {
  const longest = playedGameSummary(versions[0]);
  if (versions.length === 1) return longest;

  const reported = <T>(values: Array<T | undefined>) =>
    values.filter((value) => value !== undefined);
  const counts = reported(versions.map((v) => v.playCount));
  const first = reported(versions.map((v) => v.firstPlayedDateTime)).sort();
  return withoutUndefined({
    ...longest,
    playCount: counts.length ? counts.reduce((a, b) => a + b) : undefined,
    playDuration: versions.some((v) => v.playDuration)
      ? toPlayDuration(totalPlaySeconds(versions))
      : undefined,
    firstPlayedDateTime: first[0],
    lastPlayedDateTime: lastPlayed(versions),
    versions: versions.map((v) =>
      withoutUndefined({
        titleId: v.titleId,
        category: v.category,
        playCount: v.playCount,
        playDuration: v.playDuration,
      }),
    ),
  });
}

/** PSN times a game's versions separately, such as its PS4 and PS5 releases. */
function groupPlayedGames(
  entries: readonly PlayedGame[],
  conceptByTitle?: ReadonlyMap<string, number>,
) {
  const games = new Map<number | string, PlayedGame[]>();
  for (const entry of entries) {
    const key =
      entry.concept?.id ?? conceptByTitle?.get(entry.titleId) ?? entry.titleId;
    const versions = games.get(key);
    if (versions) versions.push(entry);
    else games.set(key, [entry]);
  }
  return games;
}

/**
 * The games a user has played the longest. PSN lists a play history only by
 * when each game was last played, so this reads all of it.
 */
export async function getMostPlayedGames(
  psn: Pick<PsnApi, "resolveAccountId" | "getAllPlayedGames">,
  user: string,
  { limit, offset }: { limit: number; offset: number },
) {
  const entries = await psn.getAllPlayedGames(await psn.resolveAccountId(user));
  const games = groupPlayedGames(entries);
  const ranked = [...games.values()]
    .map((versions) => ({
      versions: versions.sort((a, b) => playSeconds(b) - playSeconds(a)),
      seconds: totalPlaySeconds(versions),
    }))
    .sort((a, b) => b.seconds - a.seconds);

  const end = offset + limit;
  return {
    titles: ranked
      .slice(offset, end)
      .map(({ versions }) => combinedGameSummary(versions)),
    ...(end < ranked.length ? { nextOffset: end } : {}),
    totalItemCount: ranked.length,
  };
}

export interface SharedGamesOptions {
  sortBy: "recent" | "combinedPlayTime";
  limit: number;
}

function sharedGamePlayer(versions: readonly PlayedGame[]) {
  // Comparing a partial time with a complete one could give the wrong winner.
  const seconds = versions.every((v) => v.playDuration)
    ? totalPlaySeconds(versions)
    : undefined;
  return {
    seconds,
    player: withoutUndefined({
      playDuration: seconds === undefined ? undefined : toPlayDuration(seconds),
      lastPlayedDateTime: lastPlayed(versions),
      versions: versions.map(({ titleId, category }) => ({
        titleId,
        category,
      })),
    }),
  };
}

/** Games in both players' play histories, once per game across versions. */
export async function getSharedGames(
  psn: Pick<
    PsnApi,
    "resolveAccountId" | "getOwnAccountId" | "getAllPlayedGames"
  >,
  user: string,
  otherUser: string,
  { sortBy, limit }: SharedGamesOptions,
) {
  const { accountId, otherAccountId } = await resolvePlayers(
    psn,
    user,
    otherUser,
  );
  const history = async (id: string, player: string) => {
    try {
      return await psn.getAllPlayedGames(id);
    } catch (error) {
      if (!isAccountSpecificError(error)) throw error;
      throw new Error(unavailable(`Play history for "${player}"`, error));
    }
  };
  // Check the other player first so a private history stops the lookup
  // before we start paging through our own.
  const otherEntries = await history(otherAccountId, otherUser);
  const entries = await history(accountId, user);
  // An exact title id can fill in a concept missing from one history.
  const conceptByTitle = new Map<string, number>();
  for (const { titleId, concept } of [...entries, ...otherEntries]) {
    if (concept?.id !== undefined) conceptByTitle.set(titleId, concept.id);
  }
  const games = groupPlayedGames(entries, conceptByTitle);
  const otherGames = groupPlayedGames(otherEntries, conceptByTitle);
  const shared = [];
  for (const [key, versions] of games) {
    const otherVersions = otherGames.get(key);
    if (!otherVersions) continue;
    const first = sharedGamePlayer(versions);
    const second = sharedGamePlayer(otherVersions);
    const seconds =
      first.seconds !== undefined && second.seconds !== undefined
        ? first.seconds + second.seconds
        : undefined;
    const game = withoutUndefined({
      name: versions[0].name,
      conceptId: typeof key === "number" ? key : undefined,
      combinedPlayDuration:
        seconds === undefined ? undefined : toPlayDuration(seconds),
      user: first.player,
      otherUser: second.player,
    });
    // Both players have played since the earlier date. One recent play
    // alone should not put a game the other player left years ago first.
    const recent = Math.min(
      timestamp(game.user.lastPlayedDateTime),
      timestamp(game.otherUser.lastPlayedDateTime),
    );
    shared.push({ game, recent, seconds });
  }
  shared.sort((a, b) =>
    sortBy === "combinedPlayTime"
      ? (b.seconds ?? -1) - (a.seconds ?? -1) || b.recent - a.recent
      : b.recent - a.recent,
  );
  return {
    user,
    otherUser,
    sortBy,
    sharedCount: shared.length,
    games: shared.slice(0, limit).map(({ game }) => game),
    truncated: shared.length > limit,
  };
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

/**
 * A purchased library entry's store product, with its name where that says
 * more than the game's, such as an edition.
 */
function purchaseSummary(entry: PurchasedGame, gameName: string) {
  return withoutUndefined({
    productId: entry.productId,
    name: entry.name === gameName ? undefined : entry.name,
    platform: entry.platform,
    membership: entry.membership ?? undefined,
  });
}

export interface FindGamesOptions {
  query: string;
  limit: number;
  /** Also search the authenticated account's purchased library. */
  includePurchased?: boolean;
}

/** A game found by name: play history fields, trophy sets, purchases, or a mix. */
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
  /** The game's entries in the purchased library, when that was searched. */
  purchased?: ReturnType<typeof purchaseSummary>[];
}

export interface FindGamesResult {
  query: string;
  games: FoundGame[];
  /** Whether more games matched than `limit` allowed. */
  truncated: boolean;
  /** Entries searched in each list; absent for a list that could not be read. */
  playedGamesChecked?: number;
  trophyTitlesChecked?: number;
  purchasedGamesChecked?: number;
  /** Why a list could not be read, when one could not. */
  playedGamesError?: string;
  trophyTitlesError?: string;
  purchasedGamesError?: string;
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
  | "getAllPurchasedGames"
  | "getOwnAccountId"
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
 *
 * With `includePurchased`, the authenticated account's purchased library is
 * searched too: a played game gains its library entries, and a game bought
 * and never started is listed with those alone.
 */
export async function findGames(
  psn: FindGamesApi,
  user: string,
  { query, limit, includePurchased = false }: FindGamesOptions,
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
  if (
    includePurchased &&
    accountId !== "me" &&
    accountId !== (await psn.getOwnAccountId())
  ) {
    throw new Error(
      "includePurchased searches the authenticated account's own purchased " +
        'library, so it only works with user "me".',
    );
  }
  const [played, trophyTitles, purchased] = await Promise.allSettled([
    psn.getAllPlayedGames(accountId),
    psn.getAllTrophyTitles(accountId),
    includePurchased ? psn.getAllPurchasedGames() : [],
  ]);
  if (played.status === "rejected" && trophyTitles.status === "rejected") {
    throw played.reason;
  }
  const playedGames = played.status === "fulfilled" ? played.value : [];
  const trophySets =
    trophyTitles.status === "fulfilled" ? trophyTitles.value : [];
  const purchasedGames =
    purchased.status === "fulfilled" ? purchased.value : [];
  // A game bought in two editions has two library entries under one title id.
  const purchasesByTitleId = new Map<string, PurchasedGame[]>();
  for (const entry of purchasedGames) {
    const entries = purchasesByTitleId.get(entry.titleId) ?? [];
    if (!entries.some((other) => other.productId === entry.productId)) {
      entries.push(entry);
    }
    purchasesByTitleId.set(entry.titleId, entries);
  }

  const playedMatches = playedGames
    .flatMap((game) => {
      // The library may name a game differently, by its edition for one.
      const purchases = purchasesByTitleId.get(game.titleId) ?? [];
      const rank = bestRank(
        [game.name, game.localizedName, ...purchases.map(({ name }) => name)],
        wanted,
      );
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
        purchased: purchasesByTitleId
          .get(game.titleId)
          ?.map((entry) => purchaseSummary(entry, game.name)),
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

  // Bought and never started: the play history has no entry to carry these.
  const playedTitleIds = new Set(playedGames.map((game) => game.titleId));
  for (const [titleId, entries] of purchasesByTitleId) {
    if (playedTitleIds.has(titleId)) continue;
    const rank = bestRank(
      entries.map((entry) => entry.name),
      wanted,
    );
    if (rank === undefined) continue;
    const [{ name }] = entries;
    matches.push({
      rank,
      lastActive: 0,
      game: {
        name,
        titleId,
        purchased: entries.map((entry) => purchaseSummary(entry, name)),
      },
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
    ...(!includePurchased
      ? {}
      : purchased.status === "fulfilled"
        ? { purchasedGamesChecked: purchasedGames.length }
        : {
            purchasedGamesError: unavailable(
              "Purchased library",
              purchased.reason,
            ),
          }),
  };
}

/**
 * The most games rated for one look at the backlog. Each costs a request, so
 * this keeps a very large library within the time a client waits for a tool.
 */
const BACKLOG_RATING_LIMIT = 500;
/** Rating requests in flight at once. */
const BACKLOG_RATING_CONCURRENCY = 12;
/** Failed rating requests after which the remaining games are not tried. */
const BACKLOG_RATING_FAILURE_LIMIT = 5;

export interface BacklogOptions {
  platform: ReadonlyArray<"ps4" | "ps5">;
  membership?: "NONE" | "PS_PLUS";
  sortBy: "newest" | "rating";
  limit: number;
}

type BacklogApi = Pick<
  PsnApi,
  | "getAllPurchasedGames"
  | "getAllPlayedGames"
  | "getAllTrophyTitles"
  | "getProductRating"
>;

/**
 * The normalized names a trophy set may give its game: its own name, and that
 * without the "Trophies", "Trophy", or "Trophy Set" some sets end in.
 */
function trophySetGameNames({ trophyTitleName }: TrophyTitle): string[] {
  const name = normalizeGameName(trophyTitleName ?? "");
  return [name, name.replace(/ troph(?:y|ies)(?: set)?$/, "")];
}

/** An unplayed game: every copy of it in the library, newest first. */
interface UnplayedGame {
  name: string;
  copies: PurchasedGame[];
}

/**
 * The games in a library with no sign of having been played, one entry per
 * name, in library order.
 *
 * PSN gives a game's PS4 and PS5 versions separate title ids, so a copy also
 * counts as played when any title of the same game was. Names stand in where
 * PSN does not make that link, and are all a trophy list has to go by; it
 * covers games the play history lacks, such as those played on a PS Vita.
 */
function unplayedGames(
  library: readonly PurchasedGame[],
  playedGames: readonly PlayedGame[],
  trophyTitles: readonly TrophyTitle[],
): UnplayedGame[] {
  const playedIds = new Set(
    playedGames.flatMap(({ titleId, concept }) => [
      titleId,
      ...(concept?.titleIds ?? []),
    ]),
  );
  const playedNames = new Set([
    ...[
      ...playedGames.flatMap(({ name, localizedName }) => [
        name,
        localizedName,
      ]),
      ...library
        .filter(({ titleId }) => playedIds.has(titleId))
        .map(({ name }) => name),
    ].map((name) => normalizeGameName(name ?? "")),
    ...trophyTitles.flatMap(trophySetGameNames),
  ]);

  const games = new Map<string, UnplayedGame>();
  for (const copy of library) {
    // A name with no letters or digits says nothing about which game it is.
    const name = normalizeGameName(copy.name ?? "");
    if (playedIds.has(copy.titleId) || (name && playedNames.has(name))) {
      continue;
    }
    const key = name || copy.titleId;
    const game = games.get(key);
    if (game) game.copies.push(copy);
    else games.set(key, { name: copy.name, copies: [copy] });
  }
  return [...games.values()];
}

/**
 * Rates games by their store products. A failed request leaves its game
 * unrated, and repeated ones leave the rest untried: what fails several times
 * over most likely fails every time.
 */
async function rateGames(
  psn: Pick<PsnApi, "getProductRating">,
  games: readonly UnplayedGame[],
) {
  const ratings = new Map<UnplayedGame, ProductRating>();
  const failures: unknown[] = [];
  let checked = 0;
  await mapWithConcurrency(
    games.slice(0, BACKLOG_RATING_LIMIT),
    BACKLOG_RATING_CONCURRENCY,
    async (game) => {
      // The store may have dropped one copy's product and still sell another's.
      const productIds = new Set(game.copies.map(({ productId }) => productId));
      for (const productId of productIds) {
        if (failures.length >= BACKLOG_RATING_FAILURE_LIMIT) return;
        try {
          const rating = await psn.getProductRating(productId);
          if (!rating) continue;
          ratings.set(game, rating);
          break;
        } catch (error) {
          failures.push(error);
          return;
        }
      }
      checked++;
    },
  );
  const notChecked = games.length - checked;
  return {
    ratings,
    summary: {
      ratedCount: ratings.size,
      ...(notChecked > 0 ? { ratingsNotChecked: notChecked } : {}),
      ...(failures.length > 0
        ? { ratingsError: unavailable("Some ratings", failures[0]) }
        : {}),
    },
  };
}

/**
 * The games in the authenticated account's digital library that it has never
 * played, newest addition first or best rated first. `unplayedCount` covers
 * every match, whatever `limit` narrows the list to.
 */
export async function getBacklog(
  psn: BacklogApi,
  { platform, membership, sortBy, limit }: BacklogOptions,
) {
  const [library, playedGames, trophyTitles] = await Promise.all([
    psn.getAllPurchasedGames(),
    // Without the play history every game would look unplayed, so this fails.
    psn.getAllPlayedGames("me"),
    psn.getAllTrophyTitles("me").catch((error: unknown) => ({ error })),
  ]);
  const trophyTitlesRead = Array.isArray(trophyTitles);

  const wanted = ({ platform: on, membership: from }: PurchasedGame) =>
    platform.some((name) => name === on?.toLowerCase()) &&
    (membership === undefined || from === membership);
  // Filtered last: a copy left out here still shows that a game was played.
  const unplayed = unplayedGames(
    library,
    playedGames,
    trophyTitlesRead ? trophyTitles : [],
  ).flatMap(({ name, copies }) => {
    const matching = copies.filter(wanted);
    return matching.length > 0 ? [{ name, copies: matching }] : [];
  });

  const rated = sortBy === "rating" ? await rateGames(psn, unplayed) : null;
  const ratingOf = (game: UnplayedGame) => rated?.ratings.get(game);
  if (rated) {
    // Games without a rating come last, still newest first.
    unplayed.sort((a, b) => {
      const [first, second] = [ratingOf(a), ratingOf(b)];
      return (
        (second?.averageRating ?? -1) - (first?.averageRating ?? -1) ||
        (second?.totalRatingsCount ?? 0) - (first?.totalRatingsCount ?? 0)
      );
    });
  }

  return {
    unplayedCount: unplayed.length,
    sortBy,
    games: unplayed.slice(0, limit).map((game) => {
      const { type, ...starRating } = ratingOf(game) ?? {};
      return {
        name: game.name,
        ...(type ? { type } : {}),
        ...("averageRating" in starRating ? { starRating } : {}),
        copies: game.copies.map((copy) => ({
          titleId: copy.titleId,
          ...purchaseSummary(copy, game.name),
        })),
      };
    }),
    truncated: unplayed.length > limit,
    ...rated?.summary,
    purchasedGamesChecked: library.length,
    playedGamesChecked: playedGames.length,
    ...(trophyTitlesRead
      ? { trophyTitlesChecked: trophyTitles.length }
      : { trophyTitlesError: unavailable("Trophy list", trophyTitles.error) }),
  };
}

/** Whether the store lists a price as reduced from its base price. */
function isDiscounted(price: StorePrice | undefined): boolean {
  if (!price) return false;
  return (
    Boolean(price.discountText) ||
    (price.basePrice !== undefined &&
      price.discountedPrice !== undefined &&
      price.basePrice !== price.discountedPrice)
  );
}

export interface WishlistOptions {
  onSaleOnly: boolean;
}

/**
 * The authenticated account's store wishlist with current prices, in the
 * shape the store tools return. The counts cover the whole wishlist, whatever
 * `onSaleOnly` narrows the list to.
 */
export async function getWishlist(
  psn: Pick<PsnApi, "getWishlist">,
  { onSaleOnly }: WishlistOptions,
) {
  const items = (await psn.getWishlist()).map((item) => {
    const { productId: id, ...rest } = toStoreItem(item);
    return withoutUndefined(
      // A game with no product to buy yet is wishlisted by its concept id,
      // which is a plain number.
      /^\d+$/.test(id)
        ? { conceptId: id, ...rest }
        : { productId: id, ...rest },
    );
  });
  const onSale = items.filter(({ price }) => isDiscounted(price));
  return {
    totalItemCount: items.length,
    onSaleCount: onSale.length,
    items: onSaleOnly ? onSale : items,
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

/** How the per-game trophy tools take a game: a title id, or a trophy set. */
const gameReferenceParams = {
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
};

const trophyGroupIdParam = z
  .string()
  .default("all")
  .describe(
    'Trophy group: "all", "default" (the base game, which is what the ' +
      'platinum requires), or "001", "002"... for add-ons.',
  );

/**
 * Reads PSN or the store and changes nothing. Clients use this to tell which
 * calls can run without asking the user first.
 */
const READS_PSN = { readOnlyHint: true, openWorldHint: true } as const;

function jsonResult(data: unknown) {
  return {
    // Not indented: a model reads it as well without, and pays for whitespace.
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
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
      // Reports this server's own state; it does not contact PSN.
      annotations: { readOnlyHint: true, openWorldHint: false },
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
      // Opens a browser window; calling it again reuses the open one.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
      // Saves the token for the sign-in the user just completed, replacing
      // any stored one. No PSN data is changed.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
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
      // Closes the login browser and removes its temporary profile.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
      description:
        "Find a game in a user's play history and trophy list by name, in one " +
        "call. Each match carries the ids the game-specific tools take - its " +
        "titleId, and the npCommunicationId and npServiceName of each of its " +
        "trophy sets - along with play time and trophy progress. Prefer this over " +
        "paging through psn_get_played_games or psn_get_trophy_titles to look a " +
        "game up. Matching ignores case, accents, and punctuation, and needs " +
        "every word of the query to appear in the name, so try fewer words if " +
        "nothing matches. Best matches come first, then the most recently played. " +
        "It finds only games the user has played or has trophies in, unless " +
        "includePurchased is set; psn_search_store searches the whole store " +
        "catalog.",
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
        includePurchased: z
          .boolean()
          .default(false)
          .describe(
            "Also search your purchased library, which finds games you own " +
              "and have never started, and adds each match's store productId. " +
              'Only works for the authenticated account (user "me").',
          ),
      }),
    },
    handle(({ user, ...options }) => findGames(psn, user, options)),
  );

  server.registerTool(
    "psn_get_trophy_summary",
    {
      title: "Get trophy summary",
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
    handle(async ({ user, limit, offset }) => {
      const page = await psn.getTrophyTitles(
        await psn.resolveAccountId(user),
        limit,
        offset,
      );
      return {
        ...page,
        // The two icon urls would be half of the list.
        trophyTitles: (page.trophyTitles ?? []).map(
          ({ trophyTitleIconUrl: _, platinumTrophyIconUrl: __, ...title }) =>
            title,
        ),
      };
    }),
  );

  server.registerTool(
    "psn_get_title_trophies",
    {
      title: "Get a game's trophy list",
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
      annotations: READS_PSN,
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
        ...gameReferenceParams,
        status: z
          .enum(["unearned", "earned", "all"])
          .default("unearned")
          .describe(
            "Which trophies to list: unearned (most commonly earned first), " +
              "earned (most recently earned first), or all (in trophy list order). " +
              "The counts cover every trophy in the requested group either way.",
          ),
        trophyGroupId: trophyGroupIdParam,
      }),
    },
    handle(({ user, ...options }) => getTrophyProgress(psn, user, options)),
  );

  server.registerTool(
    "psn_get_recent_trophies",
    {
      title: "Get a user's recently earned trophies",
      annotations: READS_PSN,
      description:
        "List the trophies a user earned in the last few days across all their " +
        "games, newest first, in one call: each trophy's name, description, " +
        "type, and global rarity with when it was earned and in which game, " +
        "plus how many were earned in that time overall, by type, and per " +
        "game. Prefer this over going through psn_get_trophy_titles and " +
        "psn_get_earned_trophies game by game. It reads the 50 most recently " +
        "active games at most; gamesNotChecked reports any it left out, which " +
        "a smaller days value avoids.",
      inputSchema: z.object({
        user: userParam.default("me"),
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .default(7)
          .describe("How many days back to look."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .describe(
            "Max trophies to list. The counts cover every trophy earned in " +
              "that time either way.",
          ),
      }),
    },
    handle(({ user, ...options }) => getRecentTrophies(psn, user, options)),
  );

  server.registerTool(
    "psn_get_closest_platinums",
    {
      title: "Get the platinums a user is closest to",
      annotations: READS_PSN,
      description:
        "List the platinum trophies a user is closest to earning across all " +
        'their games, in one call - for questions like "which platinum am I ' +
        'closest to?" or "which game should I finish?". For each game: how many ' +
        "trophies the platinum still takes, the rarest of them with its name " +
        "and global rarity, and the share of players who earned the platinum. " +
        "Prefer this over ranking psn_get_trophy_titles by progress, which " +
        "counts add-on trophies that a platinum does not need. Covers games " +
        "with at least one trophy earned; unfinishedCount is how many there " +
        "are, whatever limit returns. Sorting by rarity reads up to 200 of " +
        "them, which can take 10 seconds; gamesNotChecked reports any left " +
        "out. " +
        "psn_get_trophy_progress with trophyGroupId default lists everything " +
        "left in one game.",
      inputSchema: z.object({
        user: userParam.default("me"),
        sortBy: z
          .enum(["remaining", "rarity"])
          .default("remaining")
          .describe(
            "remaining: fewest trophies left first. rarity: easiest first, " +
              "judged by the rarest trophy left - the one the fewest players " +
              "have earned.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max games to return."),
      }),
    },
    handle(({ user, ...options }) => getClosestPlatinums(psn, user, options)),
  );

  server.registerTool(
    "psn_compare_trophies",
    {
      title: "Compare two users' trophies in a game",
      annotations: READS_PSN,
      description:
        "Compare two users' trophies in one game, in one call: the trophies " +
        "each has earned that the other has not, with names, descriptions, " +
        "types, global rarity, and when they were earned, most commonly earned " +
        "first, plus each user's earned counts and how many trophies both or " +
        "neither have. Identify the game by titleId, or by npCommunicationId " +
        "with npServiceName. Both users need a trophy record in that trophy " +
        "set, and a game's PS4 and PS5 versions have separate sets; the other " +
        "user's trophies must also be visible to you.",
      inputSchema: z.object({
        user: userParam.default("me"),
        otherUser: z
          .string()
          .describe(
            "The PSN user to compare with: an online id (username) or a " +
              "numeric account id.",
          ),
        ...gameReferenceParams,
        trophyGroupId: trophyGroupIdParam,
      }),
    },
    handle(({ user, otherUser, ...options }) =>
      compareTrophies(psn, user, otherUser, options),
    ),
  );

  server.registerTool(
    "psn_get_played_games",
    {
      title: "Get played games",
      annotations: READS_PSN,
      description:
        "List the PS4/PS5 games a user has played, most recently played first, " +
        "with play counts, first/last played dates, total play duration, and " +
        "genres. For the most-played games, set sortBy to playTime: it ranks " +
        "the whole play history, while the default order would rank only the " +
        "games on one page. Subject to the user's privacy settings.",
      inputSchema: z.object({
        user: userParam.default("me"),
        sortBy: z
          .enum(["recent", "playTime"])
          .default("recent")
          .describe(
            "recent: most recently played first, each version of a game on its " +
              "own. playTime: longest played first, with the play time of a " +
              "game's versions (such as PS4 and PS5) added up and each one " +
              "listed under versions.",
          ),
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
    handle(async ({ user, sortBy, limit, offset }) => {
      if (sortBy === "playTime") {
        return getMostPlayedGames(psn, user, { limit, offset });
      }
      const page = await psn.getPlayedGames(
        await psn.resolveAccountId(user),
        limit,
        offset,
      );
      return { ...page, titles: (page.titles ?? []).map(playedGameSummary) };
    }),
  );

  server.registerTool(
    "psn_get_shared_games",
    {
      title: "Get games two players have both played",
      annotations: READS_PSN,
      description:
        "Compare two players' full play histories in one call. Each shared " +
        "game lists each player's play time, platform versions, and last " +
        "play date. PS4 and PS5 versions count as one game when PSN links " +
        "them. Both histories must be visible to you. Shared games do not " +
        "imply current ownership, multiplayer support, or playing together.",
      inputSchema: z.object({
        user: userParam.trim().min(1).default("me"),
        otherUser: userParam.trim().min(1),
        sortBy: z
          .enum(["recent", "combinedPlayTime"])
          .default("recent")
          .describe(
            "recent ranks by the earlier of the players' last play dates, " +
              "newest first. combinedPlayTime ranks by the sum of their " +
              "play times, longest first. Missing values come last.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(25)
          .describe("Max games to return. sharedCount covers all matches."),
      }),
    },
    handle(({ user, otherUser, ...options }) =>
      getSharedGames(psn, user, otherUser, options),
    ),
  );

  server.registerTool(
    "psn_get_purchased_games",
    {
      title: "Get purchased games",
      annotations: READS_PSN,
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

  server.registerTool(
    "psn_get_backlog",
    {
      title: "Get unplayed games",
      annotations: READS_PSN,
      description:
        "List the games in the authenticated account's digital library that it " +
        'has never played, in one call - for questions like "what should I ' +
        'play next?" or "what do I own and haven\'t started?". Prefer this over ' +
        "paging through psn_get_purchased_games for games without play time. A " +
        "game is left out if any version of it was played, so finishing the PS5 " +
        "version covers an unopened PS4 copy; a game's versions are listed " +
        "together as copies. Set sortBy to rating to rank the whole backlog by " +
        "the store's community star rating, which takes a request per game and " +
        "can take half a minute for a library of hundreds. unplayedCount covers " +
        "every match, whatever limit returns. The library includes demos, " +
        "betas, and PS Plus games, and not games on disc. Only your own account " +
        "is supported.",
      inputSchema: z.object({
        sortBy: z
          .enum(["newest", "rating"])
          .default("newest")
          .describe(
            "newest: most recently added to the library first. rating: highest " +
              "star rating first, with each game's rating and rating count; " +
              "games the store has no rating for come last.",
          ),
        platform: z
          .array(z.enum(["ps4", "ps5"]))
          .min(1)
          .max(2)
          .default(["ps4", "ps5"])
          .describe("Only games with a copy for one of these platforms."),
        membership: z
          .enum(["NONE", "PS_PLUS"])
          .optional()
          .describe(
            "NONE selects games not from PS Plus, including free ones; PS_PLUS " +
              "selects games claimed through PS Plus. Omit to include both.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(25)
          .describe("Max games to return."),
      }),
    },
    handle((options) => getBacklog(psn, options)),
  );

  server.registerTool(
    "psn_get_wishlist",
    {
      title: "Get wishlist",
      annotations: READS_PSN,
      description:
        "List the authenticated account's PlayStation Store wishlist with " +
        "current prices: each item's name, product id, platforms, base price, " +
        "sale price, and discount. Set onSaleOnly to list only the items " +
        "discounted right now; totalItemCount and onSaleCount cover the whole " +
        "wishlist either way. A price with serviceBranding, such as PS_PLUS, " +
        "is for members of that service. Only your own account is supported. " +
        "Prices and text are in the account's own store region and language, " +
        "whatever PSN_STORE_LOCALE is set to. Pass an item's productId to " +
        "psn_get_store_product for its star rating; that tool looks in the " +
        "PSN_STORE_LOCALE region, where a product from another region may not " +
        "be found.",
      inputSchema: z.object({
        onSaleOnly: z
          .boolean()
          .default(false)
          .describe("Return only the items that are discounted right now."),
      }),
    },
    handle((options) => getWishlist(psn, options)),
  );

  // ---- PlayStation Store (no PSN account required) -----------------------

  server.registerTool(
    "psn_get_store_deals",
    {
      title: "Get PlayStation Store deals",
      annotations: READS_PSN,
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
      annotations: READS_PSN,
      description:
        "Get a store product's details: current price, discount, platforms, and " +
        "community star rating with rating count and distribution. price is what " +
        "buying the product costs; subscriptionOffer, when present, is what a " +
        "subscription such as PlayStation Plus offers instead, for example the " +
        "game included in its catalog. Product ids look like " +
        '"UP0006-PPSA27360_00-26STANDARDBUNDLE" and come from psn_get_store_deals, ' +
        "psn_search_store, or psn_get_wishlist.",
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
      annotations: READS_PSN,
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
