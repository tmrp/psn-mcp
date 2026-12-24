import { mapWithConcurrency } from "./concurrency.js";
import { PsnApiError, type PsnHttpClient } from "./http.js";
import type {
  BasicPresence,
  FriendsResponse,
  GameTrophyTitle,
  GameTrophyTitlesResponse,
  PlayedGame,
  PlayedGamesResponse,
  ProductRating,
  PurchasedGame,
  PurchasedGamesPageInfo,
  PurchasedGamesResponse,
  TrophiesResponse,
  TrophyGroupsResponse,
  TrophySummary,
  TrophyTitle,
  TrophyTitlesResponse,
  UniversalSearchResponse,
  UserProfile,
  WishlistItem,
} from "./types.js";

export type NpServiceName = "trophy" | "trophy2";

export interface PurchasedGamesOptions {
  limit?: number;
  offset?: number;
  platform?: Array<"ps4" | "ps5">;
  isActive?: boolean;
  membership?: "NONE" | "PS_PLUS";
  sortDirection?: "asc" | "desc";
  includePlayTime?: boolean;
}

// Sony's library accepts persisted queries only. Reference:
// https://github.com/achievements-app/psn-api/blob/main/src/graphql/operationHashes.ts
const PURCHASED_GAMES_QUERY_HASH =
  "827a423f6a8ddca4107ac01395af2ec0eafd8396fc7fa204aaf9b7ed2eefa168";
// The SHA-256 of the wishlist query library.playstation.com/wishlist runs, as
// its Apollo client prints it: `__typename` added to every selection set and
// the selections sorted by name.
const WISHLIST_QUERY_HASH =
  "1fa88dd6c70279e3d914f7ba535b2558a7e45821d030cb2a63a8e450963d12c3";
// The SHA-256 of the query behind the star rating on store.playstation.com's
// product pages, printed the same way, with its fragment before the query and
// without the field the page marks `@client`.
const PRODUCT_RATING_QUERY_HASH =
  "799fa113378f699281e0eda3154c54e03d763f6a98ad9a1378d58b1c2cb76cec";

/** PSN answers HTTP 400 to a bulk presence request for more than 100 accounts. */
const PRESENCE_BATCH_SIZE = 100;
/** Bulk presence requests in flight at once. */
const PRESENCE_BATCH_CONCURRENCY = 4;
/** In-flight per-account presence lookups when the bulk endpoint falls short. */
const PRESENCE_LOOKUP_CONCURRENCY = 8;

/**
 * Whether a failure is specific to the accounts requested (hidden presence, a
 * rejected batch) rather than one that would fail every request: an expired
 * session, throttling, a PSN outage, or no network.
 */
export function isAccountSpecificError(error: unknown): boolean {
  return (
    error instanceof PsnApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 429
  );
}

/** Trophies requested per page when reading a whole trophy list. */
const TROPHY_PAGE_SIZE = 200;

/** Reads every page of a trophy list by following PSN's `nextOffset`. */
async function allTrophyPages(
  fetchPage: (offset: number) => Promise<TrophiesResponse>,
): Promise<TrophiesResponse> {
  const { nextOffset: firstNextOffset, ...first } = await fetchPage(0);
  const trophies = [...(first.trophies ?? [])];
  let offset = 0;
  let nextOffset = firstNextOffset;
  // An offset that does not advance would fetch the same page forever.
  while (nextOffset !== undefined && nextOffset > offset) {
    offset = nextOffset;
    const page = await fetchPage(offset);
    trophies.push(...(page.trophies ?? []));
    nextOffset = page.nextOffset;
  }
  return { ...first, trophies };
}

/** Games requested per page when reading a whole play history: PSN's maximum. */
const PLAYED_GAMES_PAGE_SIZE = 200;
/** Trophy titles requested per page when reading a whole trophy list. */
const TROPHY_TITLES_PAGE_SIZE = 800;
/**
 * Trophy titles requested per page when reading only the recently updated
 * ones, which are the first in the list.
 */
const RECENT_TROPHY_TITLES_PAGE_SIZE = 100;
/**
 * Games requested per page when reading a whole purchased library. PSN
 * returns a library of several hundred games as a single page of this size.
 */
const PURCHASED_LIBRARY_PAGE_SIZE = 1000;
/** PSN takes at most this many title ids in one trophy set lookup. */
const TROPHY_SET_LOOKUP_BATCH_SIZE = 5;
/** Trophy set lookups in flight at once. */
const TROPHY_SET_LOOKUP_CONCURRENCY = 4;

interface ListPage<T> {
  items: T[];
  totalItemCount?: number;
  nextOffset?: number;
}

/**
 * Reads every page of an offset-paginated list. PSN leaves `nextOffset` off
 * the last page, and off every page of some lists, so the number of items
 * read stands in for a missing one.
 */
async function allListPages<T>(
  fetchPage: (offset: number) => Promise<ListPage<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let offset = 0;
  while (true) {
    const page = await fetchPage(offset);
    items.push(...page.items);
    const nextOffset = page.nextOffset ?? offset + page.items.length;
    // An offset that does not advance would fetch the same page forever.
    if (page.items.length === 0 || nextOffset <= offset) break;
    if (page.totalItemCount !== undefined && nextOffset >= page.totalItemCount)
      break;
    offset = nextOffset;
  }
  return items;
}

interface GraphqlResponse<T> {
  data?: T | null;
  errors?: Array<{ message?: string }>;
}

type PurchasedGamesGraphqlResponse = GraphqlResponse<{
  purchasedTitlesRetrieve?: {
    games: PurchasedGame[];
    pageInfo?: PurchasedGamesPageInfo | null;
  } | null;
}>;

type WishlistGraphqlResponse = GraphqlResponse<{
  storeWishlistSecure?: Array<WishlistItem | null> | null;
}>;

type ProductRatingGraphqlResponse = GraphqlResponse<{
  productRetrieve?: {
    storeDisplayClassification?: string | null;
    starRating?: {
      averageRating?: number | null;
      totalRatingsCount?: number | null;
    } | null;
  } | null;
}>;

function graphqlErrorDetails(response: GraphqlResponse<unknown>): string {
  return (response?.errors ?? [])
    .map((error) => error?.message)
    .filter(Boolean)
    .join("; ");
}

/**
 * Typed wrappers around the PSN mobile and web API endpoints.
 *
 * User-scoped endpoints accept the literal string "me" (the authenticated
 * account) or a numeric account id. Use {@link resolveAccountId} to turn an
 * online id (PSN username) into an account id first.
 */
export class PsnApi {
  constructor(private readonly http: PsnHttpClient) {}

  // ---- Users -------------------------------------------------------------

  /**
   * The authenticated account's numeric id, for the places where "me" does
   * not work. The access token carries it; the trophy summary, which reports
   * it too, stands in for a token that does not.
   */
  async getOwnAccountId(): Promise<string> {
    const fromToken = await this.http.ownAccountId();
    if (fromToken) return fromToken;
    const { accountId } = await this.getTrophySummary("me");
    if (!accountId) {
      throw new Error("PSN did not report the authenticated account's id.");
    }
    return accountId;
  }

  async getProfile(accountId: string): Promise<UserProfile> {
    // Unlike the other user endpoints, this one answers "me" with HTTP 400.
    const id = accountId === "me" ? await this.getOwnAccountId() : accountId;
    return this.http.request<UserProfile>(
      `/userProfile/v1/internal/users/${encodeURIComponent(id)}/profiles`,
    );
  }

  searchPlayers(
    searchTerm: string,
    limit = 20,
  ): Promise<UniversalSearchResponse> {
    return this.http.request<UniversalSearchResponse>(
      "/search/v1/universalSearch",
      {
        method: "POST",
        body: {
          searchTerm,
          domainRequests: [
            {
              domain: "SocialAllAccounts",
              pagination: { cursor: "", pageSize: limit },
            },
          ],
        },
      },
    );
  }

  /**
   * Resolves a user reference to an account id. Accepts "me", a numeric
   * account id (passed through), or an online id which is looked up via
   * universal search and matched exactly (case-insensitively). An online id
   * the search does not know is checked against the authenticated account's
   * own, which the search leaves out.
   */
  async resolveAccountId(user: string): Promise<string> {
    const trimmed = user.trim();
    if (trimmed === "me" || /^\d+$/.test(trimmed)) return trimmed;

    const search = await this.searchPlayers(trimmed, 20);
    const results = search.domainResponses[0]?.results ?? [];
    const match = results.find(
      (r) =>
        r.socialMetadata?.onlineId?.toLowerCase() === trimmed.toLowerCase(),
    );
    if (!match?.socialMetadata?.accountId) {
      // PSN's player search does not list the account that is searching.
      const ownAccountId = await this.ownAccountIdFor(trimmed);
      if (ownAccountId) return ownAccountId;
      throw new Error(
        `No PSN user found with online id "${trimmed}". ` +
          "Try psn_search_players to find the exact online id.",
      );
    }
    return match.socialMetadata.accountId;
  }

  /** The authenticated account's id if `onlineId` is its own. */
  private async ownAccountIdFor(onlineId: string): Promise<string | undefined> {
    try {
      const accountId = await this.getOwnAccountId();
      const profile = await this.getProfile(accountId);
      return profile.onlineId?.toLowerCase() === onlineId.toLowerCase()
        ? accountId
        : undefined;
    } catch {
      // The search has answered; a failed check here must not replace that.
      return undefined;
    }
  }

  getFriends(
    accountId: string,
    limit = 100,
    offset = 0,
  ): Promise<FriendsResponse> {
    return this.http.request<FriendsResponse>(
      `/userProfile/v1/internal/users/${encodeURIComponent(accountId)}/friends`,
      { query: { limit, offset } },
    );
  }

  getBasicPresence(
    accountId: string,
  ): Promise<{ basicPresence: BasicPresence }> {
    return this.http.request<{ basicPresence: BasicPresence }>(
      `/userProfile/v1/internal/users/${encodeURIComponent(accountId)}/basicPresences`,
      { query: { type: "primary" } },
    );
  }

  getBasicPresences(
    accountIds: string[],
  ): Promise<{ basicPresences: BasicPresence[] }> {
    return this.http.request<{ basicPresences: BasicPresence[] }>(
      "/userProfile/v1/internal/users/basicPresences",
      { query: { type: "primary", accountIds: accountIds.join(",") } },
    );
  }

  /**
   * Presence for many accounts, keyed by account id. Accounts whose presence
   * PSN does not share are absent from the map.
   *
   * The bulk endpoint answers with one entry per account, an empty one for
   * each account it won't report on. It is undocumented, so if it rejects a
   * batch or returns a short list, the accounts it did not cover are looked up
   * individually: a change on Sony's side costs requests instead of data.
   */
  async getPresences(
    accountIds: readonly string[],
  ): Promise<Map<string, BasicPresence>> {
    const presences = new Map<string, BasicPresence>();
    const batches: string[][] = [];
    for (let i = 0; i < accountIds.length; i += PRESENCE_BATCH_SIZE) {
      batches.push(accountIds.slice(i, i + PRESENCE_BATCH_SIZE));
    }

    const uncovered = await mapWithConcurrency(
      batches,
      PRESENCE_BATCH_CONCURRENCY,
      async (batch) => {
        let entries: BasicPresence[];
        try {
          const response = await this.getBasicPresences(batch);
          entries = response?.basicPresences ?? [];
        } catch (error) {
          if (!isAccountSpecificError(error)) throw error;
          return batch;
        }
        for (const presence of entries) {
          if (presence?.accountId) presences.set(presence.accountId, presence);
        }
        return entries.length < batch.length
          ? batch.filter((id) => !presences.has(id))
          : [];
      },
    );

    // Once a lookup fails for a reason that affects every request, skip the
    // rest instead of repeating the same failure for each remaining account.
    const fatal: unknown[] = [];
    await mapWithConcurrency(
      uncovered.flat(),
      PRESENCE_LOOKUP_CONCURRENCY,
      async (id) => {
        if (fatal.length > 0) return;
        try {
          const { basicPresence } = await this.getBasicPresence(id);
          if (basicPresence) presences.set(id, basicPresence);
        } catch (error) {
          if (!isAccountSpecificError(error)) fatal.push(error);
        }
      },
    );
    if (fatal.length > 0) throw fatal[0];

    return presences;
  }

  // ---- Trophies ----------------------------------------------------------

  getTrophySummary(accountId: string): Promise<TrophySummary> {
    return this.http.request<TrophySummary>(
      `/trophy/v1/users/${encodeURIComponent(accountId)}/trophySummary`,
    );
  }

  getTrophyTitles(
    accountId: string,
    limit = 100,
    offset = 0,
  ): Promise<TrophyTitlesResponse> {
    return this.http.request<TrophyTitlesResponse>(
      `/trophy/v1/users/${encodeURIComponent(accountId)}/trophyTitles`,
      { query: { limit, offset } },
    );
  }

  /** Every game a user has trophies in, across all pages. */
  getAllTrophyTitles(accountId: string): Promise<TrophyTitle[]> {
    return allListPages(async (offset) => {
      const page = await this.getTrophyTitles(
        accountId,
        TROPHY_TITLES_PAGE_SIZE,
        offset,
      );
      return { ...page, items: page?.trophyTitles ?? [] };
    });
  }

  /**
   * The games a user's trophies changed in since a moment in time (epoch ms),
   * most recently updated first. PSN lists trophy titles in that order, so
   * reading stops at the first page that reaches back past the moment.
   */
  async getTrophyTitlesUpdatedSince(
    accountId: string,
    since: number,
  ): Promise<TrophyTitle[]> {
    const updatedSince = (title: TrophyTitle) =>
      Date.parse(title.lastUpdatedDateTime) >= since;
    const updated: TrophyTitle[] = [];
    let offset = 0;
    while (true) {
      const page = await this.getTrophyTitles(
        accountId,
        RECENT_TROPHY_TITLES_PAGE_SIZE,
        offset,
      );
      const titles = page?.trophyTitles ?? [];
      updated.push(...titles.filter(updatedSince));
      const oldest = titles.at(-1);
      const nextOffset = page?.nextOffset ?? offset + titles.length;
      if (
        !oldest ||
        !updatedSince(oldest) ||
        // An offset that does not advance would fetch the same page forever.
        nextOffset <= offset ||
        (page.totalItemCount !== undefined && nextOffset >= page.totalItemCount)
      ) {
        return updated;
      }
      offset = nextOffset;
    }
  }

  /** Trophy definitions for a title (names, descriptions, types). */
  getTitleTrophies(
    npCommunicationId: string,
    npServiceName: NpServiceName,
    trophyGroupId = "all",
    limit = 200,
    offset = 0,
  ): Promise<TrophiesResponse> {
    return this.http.request<TrophiesResponse>(
      `/trophy/v1/npCommunicationIds/${encodeURIComponent(npCommunicationId)}` +
        `/trophyGroups/${encodeURIComponent(trophyGroupId)}/trophies`,
      { query: { npServiceName, limit, offset } },
    );
  }

  /** A user's earned/unearned status for each trophy in a title. */
  getEarnedTrophies(
    accountId: string,
    npCommunicationId: string,
    npServiceName: NpServiceName,
    trophyGroupId = "all",
    limit = 200,
    offset = 0,
  ): Promise<TrophiesResponse> {
    return this.http.request<TrophiesResponse>(
      `/trophy/v1/users/${encodeURIComponent(accountId)}` +
        `/npCommunicationIds/${encodeURIComponent(npCommunicationId)}` +
        `/trophyGroups/${encodeURIComponent(trophyGroupId)}/trophies`,
      { query: { npServiceName, limit, offset } },
    );
  }

  /** Every trophy defined for a title, however many pages PSN splits it into. */
  getAllTitleTrophies(
    npCommunicationId: string,
    npServiceName: NpServiceName,
    trophyGroupId = "all",
  ): Promise<TrophiesResponse> {
    return allTrophyPages((offset) =>
      this.getTitleTrophies(
        npCommunicationId,
        npServiceName,
        trophyGroupId,
        TROPHY_PAGE_SIZE,
        offset,
      ),
    );
  }

  /** A user's status for every trophy in a title, across all pages. */
  getAllEarnedTrophies(
    accountId: string,
    npCommunicationId: string,
    npServiceName: NpServiceName,
    trophyGroupId = "all",
  ): Promise<TrophiesResponse> {
    return allTrophyPages((offset) =>
      this.getEarnedTrophies(
        accountId,
        npCommunicationId,
        npServiceName,
        trophyGroupId,
        TROPHY_PAGE_SIZE,
        offset,
      ),
    );
  }

  /** A trophy set's name, platform, and groups (base game and add-ons). */
  getTrophyGroups(
    npCommunicationId: string,
    npServiceName: NpServiceName,
  ): Promise<TrophyGroupsResponse> {
    return this.http.request<TrophyGroupsResponse>(
      `/trophy/v1/npCommunicationIds/${encodeURIComponent(npCommunicationId)}` +
        "/trophyGroups",
      { query: { npServiceName } },
    );
  }

  /**
   * The trophy sets behind game title ids such as "PPSA01325_00", with the
   * user's progress in each. A game maps to several sets (a collection) or to
   * none (the account has not played it, or it has no trophies). PSN takes at
   * most 5 title ids, answers in its own order, and rejects the whole request
   * with HTTP 404 if any id belongs to no game.
   */
  getGameTrophyTitles(
    accountId: string,
    npTitleIds: readonly string[],
  ): Promise<GameTrophyTitlesResponse> {
    return this.http.request<GameTrophyTitlesResponse>(
      `/trophy/v1/users/${encodeURIComponent(accountId)}/titles/trophyTitles`,
      { query: { npTitleIds: npTitleIds.join(",") } },
    );
  }

  /**
   * The trophy sets behind any number of game title ids, keyed by title id. A
   * game with no trophies maps to an empty list; a title id PSN will not
   * report on is absent from the map.
   *
   * One title id PSN does not know fails its whole batch, so the ids of a
   * rejected batch are looked up one at a time.
   */
  async getTrophySetsByTitleId(
    accountId: string,
    npTitleIds: readonly string[],
  ): Promise<Map<string, GameTrophyTitle[]>> {
    const sets = new Map<string, GameTrophyTitle[]>();
    const lookUp = async (ids: readonly string[]) => {
      const response = await this.getGameTrophyTitles(accountId, ids);
      for (const title of response?.titles ?? []) {
        sets.set(title.npTitleId, title.trophyTitles ?? []);
      }
    };
    /** Whether the lookup succeeded; throws what would fail every request. */
    const tryLookUp = async (ids: readonly string[]) => {
      try {
        await lookUp(ids);
        return true;
      } catch (error) {
        if (!isAccountSpecificError(error)) throw error;
        return false;
      }
    };

    const batches: string[][] = [];
    for (let i = 0; i < npTitleIds.length; i += TROPHY_SET_LOOKUP_BATCH_SIZE) {
      batches.push(npTitleIds.slice(i, i + TROPHY_SET_LOOKUP_BATCH_SIZE));
    }
    await mapWithConcurrency(
      batches,
      TROPHY_SET_LOOKUP_CONCURRENCY,
      async (batch) => {
        if ((await tryLookUp(batch)) || batch.length === 1) return;
        for (const id of batch) await tryLookUp([id]);
      },
    );
    return sets;
  }

  // ---- Game library ------------------------------------------------------

  /**
   * Runs one of the web API's persisted GraphQL queries, which it takes by
   * the hash of their text and only if Sony has whitelisted it.
   */
  private async persistedQuery<T>(
    operationName: string,
    sha256Hash: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    try {
      return await this.http.request<T>("/graphql/v1/op", {
        api: "web",
        // Apollo's CSRF protection also requires a header on bodyless GETs.
        headers: { "apollo-require-preflight": "true" },
        query: {
          operationName,
          variables: JSON.stringify(variables),
          extensions: JSON.stringify({
            persistedQuery: { version: 1, sha256Hash },
          }),
        },
      });
    } catch (error) {
      if (
        error instanceof PsnApiError &&
        error.message.includes("not whitelisted")
      ) {
        throw new PsnApiError(
          `${error.message}. PSN has changed its ${operationName} query, so psn-mcp needs updating.`,
          error.status,
          error.body,
        );
      }
      throw error;
    }
  }

  /** Digital purchases for the authenticated account, including unplayed games. */
  async getPurchasedGames(
    options: PurchasedGamesOptions = {},
  ): Promise<PurchasedGamesResponse> {
    const result =
      options.membership === "NONE"
        ? await this.getPurchasedGamesWithoutPsPlus(options)
        : await this.getPurchasedGamesPage(options);
    if ((options.includePlayTime ?? true) && result.games.length > 0) {
      try {
        result.games = await this.addPlayTime(result.games);
      } catch (error) {
        result.playTimeError =
          "Play time unavailable: " +
          (error instanceof Error ? error.message : String(error));
      }
    }
    return result;
  }

  /** Fetch one raw library page without play-history enrichment. */
  private async getPurchasedGamesPage(
    options: PurchasedGamesOptions,
  ): Promise<PurchasedGamesResponse> {
    const {
      limit = 50,
      offset = 0,
      platform = ["ps4", "ps5"],
      isActive = true,
      membership,
      sortDirection = "desc",
    } = options;
    const response = await this.persistedQuery<PurchasedGamesGraphqlResponse>(
      "getPurchasedGameList",
      PURCHASED_GAMES_QUERY_HASH,
      {
        isActive,
        platform,
        size: limit,
        start: offset,
        sortBy: "ACTIVE_DATE",
        sortDirection,
        membership,
      },
    );

    // GraphQL can report failures (including expired query hashes) with HTTP 200.
    if (response?.errors?.length) {
      throw new Error(
        `PSN purchased games query failed: ${graphqlErrorDetails(response) || "Unknown GraphQL error"}`,
      );
    }
    const library = response?.data?.purchasedTitlesRetrieve;
    if (!library || !Array.isArray(library.games)) {
      throw new Error("PSN purchased games query returned no valid game list.");
    }

    const { games } = library;
    const pageInfo = library.pageInfo ?? undefined;
    const hasMore = pageInfo ? !pageInfo.isLast : games.length === limit;
    const nextOffset = pageInfo
      ? pageInfo.offset + pageInfo.size
      : offset + games.length;
    return {
      games,
      ...(pageInfo ? { pageInfo, totalItemCount: pageInfo.totalCount } : {}),
      ...(hasMore && games.length > 0 && nextOffset > offset
        ? { nextOffset }
        : {}),
    };
  }

  /**
   * Every active game in the authenticated account's digital library, newest
   * first, without play time.
   */
  getAllPurchasedGames(): Promise<PurchasedGame[]> {
    return allListPages(async (offset) => {
      const page = await this.getPurchasedGamesPage({
        limit: PURCHASED_LIBRARY_PAGE_SIZE,
        offset,
      });
      return { ...page, items: page.games };
    });
  }

  /**
   * The authenticated account's store wishlist, in PSN's order, priced for
   * the account's own store region and named in its language.
   */
  async getWishlist(): Promise<WishlistItem[]> {
    const response = await this.persistedQuery<WishlistGraphqlResponse>(
      "storeRetrieveWishlist",
      WISHLIST_QUERY_HASH,
      {},
    );
    const items = response?.data?.storeWishlistSecure;
    // PSN reports a product it cannot price in `errors`, next to a list that
    // still names it, so only a missing list is a failure.
    if (!Array.isArray(items)) {
      throw new Error(
        `PSN wishlist query failed: ${graphqlErrorDetails(response) || "PSN returned no wishlist."}`,
      );
    }
    return items.filter((item): item is WishlistItem => Boolean(item?.id));
  }

  /**
   * The store community's rating of a product, or undefined if the store has
   * none, as for a product it no longer sells.
   *
   * Asked for as the signed-in account, so the product is looked up in the
   * account's own store region: a store lists only its own region's products.
   */
  async getProductRating(
    productId: string,
  ): Promise<ProductRating | undefined> {
    const response = await this.persistedQuery<ProductRatingGraphqlResponse>(
      "wcaProductStarRatingRetrive", // Sony's spelling
      PRODUCT_RATING_QUERY_HASH,
      { productId },
    );
    // PSN reports a product the store does not list in `errors`, with HTTP 200.
    const product = response?.data?.productRetrieve;
    const rating = product?.starRating;
    if (!rating?.averageRating) return undefined;
    return {
      averageRating: rating.averageRating,
      totalRatingsCount: rating.totalRatingsCount ?? 0,
      ...(product?.storeDisplayClassification
        ? { type: product.storeDisplayClassification }
        : {}),
    };
  }

  /** Sony accepts NONE but returns an empty library, so filter raw pages here. */
  private async getPurchasedGamesWithoutPsPlus(
    options: PurchasedGamesOptions,
  ): Promise<PurchasedGamesResponse> {
    const { limit = 50, offset = 0 } = options;
    const rawPageSize = 100;
    const games: PurchasedGame[] = [];
    let matchedCount = 0;
    let rawOffset = 0;

    while (true) {
      const page = await this.getPurchasedGamesPage({
        ...options,
        membership: undefined,
        limit: rawPageSize,
        offset: rawOffset,
      });
      const info = page.pageInfo;
      if (
        info &&
        (typeof info.isLast !== "boolean" ||
          info.offset !== rawOffset ||
          !Number.isSafeInteger(info.size) ||
          info.size < 0 ||
          !Number.isSafeInteger(info.totalCount) ||
          info.totalCount < 0 ||
          (!info.isLast && (info.size === 0 || page.games.length === 0)))
      ) {
        throw new Error("PSN purchased games returned invalid pagination.");
      }

      for (const game of page.games) {
        if (game?.membership !== "NONE") continue;
        if (matchedCount >= offset && games.length < limit) games.push(game);
        matchedCount++;
      }

      const exhausted = info ? info.isLast : page.games.length < rawPageSize;
      const hasMore = matchedCount > offset + games.length;
      // Look ahead for an actual matching entitlement before exposing nextOffset.
      // Only a completed scan can supply the exact filtered total and pageInfo.
      if (exhausted || hasMore) {
        return {
          games,
          ...(hasMore ? { nextOffset: offset + games.length } : {}),
          ...(exhausted
            ? {
                totalItemCount: matchedCount,
                pageInfo: {
                  offset,
                  size: limit,
                  totalCount: matchedCount,
                  isLast: !hasMore,
                },
              }
            : {}),
        };
      }

      const nextOffset = page.nextOffset;
      if (
        nextOffset === undefined ||
        !Number.isSafeInteger(nextOffset) ||
        nextOffset <= rawOffset ||
        (info && nextOffset >= info.totalCount)
      ) {
        throw new Error("PSN purchased games returned invalid pagination.");
      }
      rawOffset = nextOffset;
    }
  }

  /** Scan play history until every purchased title is matched or history ends. */
  private async addPlayTime(games: PurchasedGame[]): Promise<PurchasedGame[]> {
    const remaining = new Set(games.map((game) => game.titleId));
    const matches = new Map<string, PlayedGame>();
    let offset = 0;
    while (remaining.size > 0) {
      const page = await this.getPlayedGames("me", 200, offset);
      if (
        !Array.isArray(page?.titles) ||
        !Number.isInteger(page.totalItemCount) ||
        page.totalItemCount < 0
      ) {
        throw new Error("PSN play history returned no valid game list.");
      }
      for (const title of page.titles) {
        // Exact IDs keep different platforms and editions separate.
        if (remaining.delete(title.titleId)) matches.set(title.titleId, title);
      }
      if (remaining.size === 0 || page.titles.length === 0) break;

      const nextOffset = page.nextOffset ?? offset + page.titles.length;
      if (nextOffset >= page.totalItemCount) break;
      if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
        throw new Error("PSN play history returned invalid pagination.");
      }
      offset = nextOffset;
    }
    return games.map((game) => {
      const played = matches.get(game.titleId);
      if (!played) return game;
      return {
        ...game,
        playDuration: played.playDuration,
        playCount: played.playCount,
        firstPlayedDateTime: played.firstPlayedDateTime,
        lastPlayedDateTime: played.lastPlayedDateTime,
      };
    });
  }

  getPlayedGames(
    accountId: string,
    limit = 50,
    offset = 0,
  ): Promise<PlayedGamesResponse> {
    return this.http.request<PlayedGamesResponse>(
      `/gamelist/v2/users/${encodeURIComponent(accountId)}/titles`,
      {
        query: {
          categories: "ps4_game,ps5_native_game,pspc_game",
          limit,
          offset,
        },
      },
    );
  }

  /** Every game in a user's play history, across all pages. */
  getAllPlayedGames(accountId: string): Promise<PlayedGame[]> {
    return allListPages(async (offset) => {
      const page = await this.getPlayedGames(
        accountId,
        PLAYED_GAMES_PAGE_SIZE,
        offset,
      );
      return { ...page, items: page?.titles ?? [] };
    });
  }
}
