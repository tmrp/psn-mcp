/**
 * PlayStation Store catalog access (deals, search, product details).
 *
 * No authentication is required - this is the public web store, read the two
 * ways the store's own pages get their data:
 *
 * - A product page embeds its Apollo state (name, price, platforms) and
 *   micro-frontend payloads (star ratings) in a __NEXT_DATA__ JSON blob.
 * - Category and search pages load their results in the browser from the
 *   store's GraphQL API, which only runs the queries Sony has whitelisted and
 *   takes them by the hash of their text.
 */

import { mapWithConcurrency } from "./concurrency.js";

const STORE_BASE = "https://store.playstation.com";
const STORE_GRAPHQL = "https://web.np.playstation.com/api/graphql/v1/op";

// The hashes store.playstation.com sends for its category grid and search
// queries, read from the requests its pages make. A hash changes when Sony
// changes the query; the API then answers "Query <hash> not whitelisted" to a
// hash it has retired.
const CATEGORY_GRID_QUERY_HASH =
  "88c0b9a1273c6d320c51cd73e390924e21ae28bf09f01cde8b84b1034b16cd03";
const SEARCH_QUERY_HASH =
  "4df6284f982e57bec70f23c77e2c219dc792eb19af7fb3d3a81767aa3f1958aa";

/** The store's evergreen "All deals" category. */
export const ALL_DEALS_CATEGORY_ID = "3f772501-f6f8-49b7-abac-874a88ca4897";

const PAGE_SIZE = 24; // what the store's own category grid and search request

export class PsnStoreError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "PsnStoreError";
  }
}

export interface StorePrice {
  basePrice?: string;
  discountedPrice?: string;
  discountText?: string;
  isFree?: boolean;
  isTiedToSubscription?: boolean;
}

export interface StoreItem {
  productId: string;
  name: string;
  type?: string;
  platforms?: string[];
  price?: StorePrice;
  imageUrl?: string;
}

export interface StarRating {
  averageRating: number;
  totalRatingsCount: number;
  ratingsDistribution?: Array<{ rating: number; percentage: string }>;
}

export interface CategoryGridPage {
  categoryId: string;
  page: number;
  pageSize: number;
  totalCount?: number;
  items: StoreItem[];
}

export interface StoreProduct extends StoreItem {
  starRating?: StarRating;
  conceptId?: string;
  url: string;
}

interface ApolloEntity {
  __typename?: string;
  [key: string]: unknown;
}

type ApolloState = Record<string, ApolloEntity>;

interface ApolloRef {
  __ref?: string;
}

interface BatarangPayload {
  cache?: ApolloState;
}

interface StoreGraphqlResponse<T> {
  data?: T | null;
  errors?: Array<{ message?: unknown }> | null;
  /** How the API reports a query hash it does not accept. */
  message?: unknown;
}

export class PsnStore {
  constructor(private readonly locale: string = "en-us") {}

  private async fetchNextData(path: string): Promise<{
    apollo: ApolloState;
    pageProps: Record<string, unknown>;
  }> {
    const url = `${STORE_BASE}/${this.locale}${path}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new PsnStoreError(
        `PlayStation Store request to ${url} failed with HTTP ${res.status}`,
        res.status,
      );
    }
    const html = await res.text();
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s,
    );
    if (!match) {
      throw new PsnStoreError(
        `Could not find embedded page data at ${url}; the store layout may have changed.`,
      );
    }
    const data = JSON.parse(match[1]) as {
      props?: {
        apolloState?: ApolloState;
        pageProps?: Record<string, unknown>;
      };
    };
    return {
      apollo: data.props?.apolloState ?? {},
      pageProps: data.props?.pageProps ?? {},
    };
  }

  /** Runs one of the store's whitelisted GraphQL queries, named by its hash. */
  private async query<T>(
    operationName: string,
    sha256Hash: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const url = new URL(STORE_GRAPHQL);
    url.searchParams.set("operationName", operationName);
    url.searchParams.set("variables", JSON.stringify(variables));
    url.searchParams.set(
      "extensions",
      JSON.stringify({ persistedQuery: { version: 1, sha256Hash } }),
    );
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        // Apollo's CSRF protection also requires a header on bodyless GETs.
        "apollo-require-preflight": "true",
        // Region, language, and currency; without it PSN picks them by IP.
        "X-PSN-Store-Locale-Override": this.locale,
      },
      signal: AbortSignal.timeout(30_000),
    });

    let body: StoreGraphqlResponse<T> | undefined;
    try {
      body = (await res.json()) as StoreGraphqlResponse<T>;
    } catch {
      // Not JSON; the status alone describes the failure.
    }
    // GraphQL reports failures such as an unknown category with HTTP 200.
    const details = [
      body?.message,
      ...(body?.errors ?? []).map((e) => e?.message),
    ]
      .filter(
        (message): message is string =>
          typeof message === "string" && message.trim().length > 0,
      )
      .join("; ");
    if (!res.ok || details) {
      throw new PsnStoreError(
        `PlayStation Store ${operationName} query failed` +
          (res.ok ? "" : ` with HTTP ${res.status}`) +
          (details ? `: ${details}` : "") +
          (details.includes("not whitelisted")
            ? ". The store has changed this query, so psn-mcp needs updating."
            : ""),
        res.ok ? undefined : res.status,
      );
    }
    if (!body?.data) {
      throw new PsnStoreError(
        `PlayStation Store ${operationName} query returned no data.`,
      );
    }
    return body.data;
  }

  private toStorePrice(value: unknown): StorePrice | undefined {
    if (!value || typeof value !== "object") return undefined;
    const price = value as Record<string, unknown>;
    const discountText = [
      price.discountText,
      price.displayDiscountText,
      price.savingTag,
    ].find(
      (field): field is string => typeof field === "string" && field.length > 0,
    );
    const normalized: StorePrice = {
      basePrice:
        typeof price.basePrice === "string" ? price.basePrice : undefined,
      discountedPrice:
        typeof price.discountedPrice === "string"
          ? price.discountedPrice
          : undefined,
      discountText,
      isFree: typeof price.isFree === "boolean" ? price.isFree : undefined,
      isTiedToSubscription:
        typeof price.isTiedToSubscription === "boolean"
          ? price.isTiedToSubscription
          : undefined,
    };
    return Object.values(normalized).some((field) => field !== undefined)
      ? normalized
      : undefined;
  }

  private toStoreItem(
    entity: ApolloEntity,
    priceOverride?: StorePrice,
  ): StoreItem {
    const price = priceOverride ?? this.toStorePrice(entity.price);
    const media = entity.media as
      Array<{ type: string; url: string; role: string }> | undefined;
    const image =
      media?.find((m) => m.type === "IMAGE" && m.role === "MASTER") ??
      media?.find((m) => m.type === "IMAGE");
    return {
      productId: String(entity.id ?? ""),
      name: String(entity.name ?? ""),
      type: (entity.localizedStoreDisplayClassification ??
        entity.storeDisplayClassification) as string | undefined,
      platforms: entity.platforms as string[] | undefined,
      price,
      imageUrl: image?.url,
    };
  }

  private extractBatarangCaches(
    pageProps: Record<string, unknown>,
  ): ApolloState[] {
    const batarangs = pageProps.batarangs as
      Record<string, { text?: string }> | undefined;
    const caches: ApolloState[] = [];

    for (const batarang of Object.values(batarangs ?? {})) {
      const text = batarang.text;
      if (!text) continue;
      const inner = text.match(/<script[^>]*>(.*)<\/script>/s)?.[1];
      if (!inner) continue;
      try {
        const payload = JSON.parse(inner) as BatarangPayload;
        if (payload.cache) caches.push(payload.cache);
      } catch {
        // A malformed optional micro-frontend must not hide the base product.
      }
    }
    return caches;
  }

  private mergeProductEntities(
    states: ApolloState[],
    productId: string,
  ): ApolloEntity | undefined {
    const matches: ApolloEntity[] = [];
    for (const state of states) {
      for (const [key, value] of Object.entries(state)) {
        const productKey = `Product:${productId}`;
        if (
          (key === productKey ||
            key.startsWith(`${productKey}:`) ||
            (value.__typename === "Product" && value.id === productId)) &&
          !matches.includes(value)
        ) {
          matches.push(value);
        }
      }
    }
    return matches.length > 0 ? Object.assign({}, ...matches) : undefined;
  }

  private findProductPrice(
    product: ApolloEntity,
    states: ApolloState[],
    productId: string,
  ): StorePrice | undefined {
    const direct = this.toStorePrice(product.price);
    if (direct) return direct;

    const ctaRefs = (product.webctas as ApolloRef[] | undefined) ?? [];
    for (const ref of ctaRefs) {
      if (!ref.__ref) continue;
      for (const state of states) {
        const price = this.toStorePrice(state[ref.__ref]?.price);
        if (price) return price;
      }
    }

    // Current product pages keep the price on a GameCTA entity in a
    // micro-frontend cache. The primary product id is part of that entity key.
    for (const state of states) {
      for (const [key, value] of Object.entries(state)) {
        const matchesProduct = key.split(":").some((segment) => {
          if (segment === productId) return true;
          const skuSuffix = segment.slice(productId.length);
          return (
            segment.startsWith(`${productId}-U`) && /^-U\d+$/.test(skuSuffix)
          );
        });
        if (value.__typename !== "GameCTA" || !matchesProduct) {
          continue;
        }
        const price = this.toStorePrice(value.price);
        if (price) return price;
      }
    }
    return undefined;
  }

  private toStarRating(value: unknown): StarRating | undefined {
    if (!value || typeof value !== "object") return undefined;
    const rating = value as {
      averageRating?: number;
      totalRatingsCount?: number;
      ratingsDistribution?: Array<{ rating: number; percentage: string }>;
    };
    if (rating.averageRating === undefined) return undefined;
    return {
      averageRating: rating.averageRating,
      totalRatingsCount: rating.totalRatingsCount ?? 0,
      ratingsDistribution: rating.ratingsDistribution?.map(
        ({ rating: score, percentage }) => ({ rating: score, percentage }),
      ),
    };
  }

  /** One page (24 items) of a store category grid, e.g. the "All deals" category. */
  async getCategoryGrid(
    categoryId: string,
    page = 1,
  ): Promise<CategoryGridPage> {
    const { categoryGridRetrieve: grid } = await this.query<{
      categoryGridRetrieve?: {
        products?: ApolloEntity[] | null;
        pageInfo?: { totalCount?: number } | null;
      } | null;
    }>("categoryGridRetrieve", CATEGORY_GRID_QUERY_HASH, {
      id: categoryId,
      pageArgs: { size: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
      // The store's own defaults: its sort order, no filters.
      sortBy: null,
      filterBy: [],
      facetOptions: [],
    });
    if (!grid) {
      throw new PsnStoreError(
        `No category grid found for category ${categoryId} (page ${page}). ` +
          "The category id may be invalid or the page out of range.",
      );
    }

    return {
      categoryId,
      page,
      pageSize: PAGE_SIZE,
      totalCount: grid.pageInfo?.totalCount,
      items: (grid.products ?? [])
        .filter((product) => Boolean(product?.id))
        .map((product) => this.toStoreItem(product)),
    };
  }

  /** Product details including price and the community star rating. */
  async getProduct(productId: string): Promise<StoreProduct> {
    const { apollo, pageProps } = await this.fetchNextData(
      `/product/${encodeURIComponent(productId)}`,
    );

    // Sony now normalizes product pages across several independently rendered
    // micro-frontends. Merge every fragment for this exact product so the
    // result contains the image/platform/type fields as well as the base name.
    const states = [apollo, ...this.extractBatarangCaches(pageProps)];
    const entity = this.mergeProductEntities(states, productId);
    if (!entity) {
      throw new PsnStoreError(
        `Product ${productId} not found on the PlayStation Store.`,
      );
    }

    const concept = entity.concept as
      { __ref?: string; id?: string | number } | undefined;
    const conceptId =
      entity.conceptId == null
        ? (concept?.id?.toString() ?? concept?.__ref?.replace(/^Concept:/, ""))
        : String(entity.conceptId);

    return {
      ...this.toStoreItem(
        entity,
        this.findProductPrice(entity, states, productId),
      ),
      starRating:
        this.toStarRating(entity.starRating) ??
        this.extractStarRating(pageProps, productId),
      conceptId,
      url: `${STORE_BASE}/${this.locale}/product/${encodeURIComponent(productId)}`,
    };
  }

  /**
   * Star ratings are rendered by the "star-rating" micro-frontend, whose
   * Apollo cache is embedded in the page as an inner JSON script tag.
   */
  private extractStarRating(
    pageProps: Record<string, unknown>,
    productId: string,
  ): StarRating | undefined {
    const batarangs = pageProps.batarangs as
      Record<string, { text?: string }> | undefined;
    const text = batarangs?.["star-rating"]?.text;
    if (!text) return undefined;

    const inner = text.match(/<script[^>]*>(.*)<\/script>/s)?.[1];
    if (!inner) return undefined;

    try {
      const payload = JSON.parse(inner) as BatarangPayload;
      const cached =
        payload.cache?.[`Product:${productId}`] ??
        Object.values(payload.cache ?? {}).find(
          (v) =>
            v.__typename === "Product" && v.id === productId && v.starRating,
        );
      return this.toStarRating(cached?.starRating);
    } catch {
      return undefined;
    }
  }

  /** Search the store catalog (games, add-ons, bundles) by name. */
  async search(term: string): Promise<StoreItem[]> {
    const { universalSearch } = await this.query<{
      universalSearch?: { results?: ApolloEntity[] | null } | null;
    }>("getSearchResults", SEARCH_QUERY_HASH, {
      searchTerm: term,
      pageSize: PAGE_SIZE,
      pageOffset: 0,
      nextCursor: "",
    });
    // Results also include concepts: games listed before they have a product
    // to buy, which carry neither a product id nor a price.
    return (universalSearch?.results ?? [])
      .filter(
        (result) =>
          result?.__typename === "Product" && result.id && result.name,
      )
      .map((result) => this.toStoreItem(result));
  }

  /**
   * A page of deals, optionally enriched with each product's star rating
   * (one extra page fetch per product, done concurrently).
   */
  async getDeals(
    page = 1,
    includeRatings = false,
    categoryId = ALL_DEALS_CATEGORY_ID,
  ): Promise<
    CategoryGridPage & { items: Array<StoreItem & { starRating?: StarRating }> }
  > {
    const grid = await this.getCategoryGrid(categoryId, page);
    if (!includeRatings) return grid;

    const items = await mapWithConcurrency(grid.items, 6, async (item) => {
      try {
        const product = await this.getProduct(item.productId);
        return { ...item, starRating: product.starRating };
      } catch {
        return item; // rating unavailable; keep the deal itself
      }
    });
    return { ...grid, items };
  }
}
