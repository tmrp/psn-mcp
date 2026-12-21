import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PsnStore, PsnStoreError } from "../psn/store.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function storePage(nextData: object): Response {
  // Next.js escapes "<" inside the JSON blob so nested markup (like the
  // star-rating payload's own <script> tag) can't terminate the outer tag.
  const json = JSON.stringify(nextData).replace(/</g, "\\u003c");
  const html =
    "<html><head><title>All deals | PlayStation Store</title></head><body>" +
    `<script id="__NEXT_DATA__" type="application/json">${json}</script>` +
    "</body></html>";
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

/** A request to the store's GraphQL API, as `fetch` received it. */
function graphqlRequest(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(String(input));
  const param = (name: string) =>
    JSON.parse(url.searchParams.get(name) ?? "null") as Record<string, unknown>;
  return {
    endpoint: url.origin + url.pathname,
    operationName: url.searchParams.get("operationName"),
    variables: param("variables"),
    extensions: param("extensions"),
    headers: new Headers(init?.headers),
  };
}

const isGraphql = (input: string | URL | Request) =>
  String(input).startsWith("https://web.np.playstation.com/api/graphql/");

const productEntity = {
  __typename: "Product",
  id: "UP0000-PPSA00000_00-EXAMPLE",
  name: "Example Game",
  platforms: ["PS5"],
  storeDisplayClassification: "FULL_GAME",
  price: {
    basePrice: "$59.99",
    discountedPrice: "$19.79",
    discountText: "-67%",
    isFree: false,
  },
  media: [
    { type: "IMAGE", role: "MASTER", url: "https://img.example/master.png" },
  ],
};

test("getCategoryGrid reads a page of a category from the store's GraphQL API", async () => {
  const requests: ReturnType<typeof graphqlRequest>[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(graphqlRequest(input, init));
    return Response.json({
      data: {
        categoryGridRetrieve: {
          __typename: "CategoryGrid",
          pageInfo: { totalCount: 321, offset: 24, size: 24, isLast: false },
          products: [productEntity, { __typename: "Product", name: "No id" }],
          concepts: null,
        },
      },
    });
  };

  const store = new PsnStore("de-de");
  const grid = await store.getCategoryGrid("cat-1", 2);

  assert.deepEqual(grid, {
    categoryId: "cat-1",
    page: 2,
    pageSize: 24,
    totalCount: 321,
    items: [
      {
        productId: "UP0000-PPSA00000_00-EXAMPLE",
        name: "Example Game",
        type: "FULL_GAME",
        platforms: ["PS5"],
        price: {
          basePrice: "$59.99",
          discountedPrice: "$19.79",
          discountText: "-67%",
          isFree: false,
          isTiedToSubscription: undefined,
        },
        imageUrl: "https://img.example/master.png",
      },
    ],
  });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(
    request.endpoint,
    "https://web.np.playstation.com/api/graphql/v1/op",
  );
  assert.equal(request.operationName, "categoryGridRetrieve");
  assert.deepEqual(request.variables, {
    id: "cat-1",
    pageArgs: { size: 24, offset: 24 },
    sortBy: null,
    filterBy: [],
    facetOptions: [],
  });
  assert.deepEqual(request.extensions, {
    persistedQuery: {
      version: 1,
      sha256Hash:
        "88c0b9a1273c6d320c51cd73e390924e21ae28bf09f01cde8b84b1034b16cd03",
    },
  });
  // The locale header selects the region; the other satisfies Apollo's CSRF check.
  assert.equal(request.headers.get("x-psn-store-locale-override"), "de-de");
  assert.equal(request.headers.get("apollo-require-preflight"), "true");
  assert.equal(request.headers.has("authorization"), false);
});

test("getProduct parses the star-rating micro-frontend payload", async () => {
  const ratingCache = {
    cache: {
      "Product:UP0000-PPSA00000_00-EXAMPLE": {
        __typename: "Product",
        id: "UP0000-PPSA00000_00-EXAMPLE",
        starRating: {
          averageRating: 4.61,
          totalRatingsCount: 12345,
          ratingsDistribution: [{ rating: 5, percentage: "78%" }],
        },
      },
    },
  };
  globalThis.fetch = async () =>
    storePage({
      props: {
        apolloState: { "Product:UP0000-PPSA00000_00-EXAMPLE": productEntity },
        pageProps: {
          batarangs: {
            "star-rating": {
              text: `<script id="env:x" type="application/json">${JSON.stringify(ratingCache)}</script>`,
            },
          },
        },
      },
    });

  const store = new PsnStore("en-us");
  const product = await store.getProduct("UP0000-PPSA00000_00-EXAMPLE");
  assert.equal(product.name, "Example Game");
  assert.equal(product.starRating?.averageRating, 4.61);
  assert.equal(product.starRating?.totalRatingsCount, 12345);
  assert.deepEqual(product.starRating?.ratingsDistribution, [
    { rating: 5, percentage: "78%" },
  ]);
});

test("getProduct merges product fragments and resolves a micro-frontend CTA price", async () => {
  const productId = "UP0000-PPSA00000_00-EXAMPLE";
  const ctaRef = `GameCTA:ADD_TO_CART:${productId}-U001:OUTRIGHT`;
  const fragment = (cache: object) => ({
    text: `<script type="application/json">${JSON.stringify({ cache })}</script>`,
  });

  globalThis.fetch = async () =>
    storePage({
      props: {
        // The current live product page exposes only this skeletal locale key
        // in its root Apollo state.
        apolloState: {
          [`Product:${productId}:en-us`]: {
            __typename: "Product",
            id: productId,
            name: "Example Game",
          },
        },
        pageProps: {
          batarangs: {
            "background-image": fragment({
              [`Product:${productId}`]: {
                __typename: "Product",
                id: productId,
                media: [
                  {
                    type: "IMAGE",
                    role: "MASTER",
                    url: "https://img.example/product.png",
                  },
                ],
              },
            }),
            cta: fragment({
              [ctaRef]: {
                __typename: "GameCTA",
                price: {
                  basePrice: "$59.99",
                  discountedPrice: "$19.79",
                  displayDiscountText: "",
                  savingTag: "Save 67%",
                  isFree: false,
                  isTiedToSubscription: false,
                },
              },
              [`Product:${productId}`]: {
                __typename: "Product",
                id: productId,
                concept: { __ref: "Concept:12345" },
                platforms: ["PS5"],
                storeDisplayClassification: "Full Game",
                webctas: [{ __ref: ctaRef }],
              },
            }),
          },
        },
      },
    });

  const product = await new PsnStore("en-us").getProduct(productId);
  assert.equal(product.name, "Example Game");
  assert.deepEqual(product.platforms, ["PS5"]);
  assert.equal(product.type, "Full Game");
  assert.equal(product.imageUrl, "https://img.example/product.png");
  assert.equal(product.price?.basePrice, "$59.99");
  assert.equal(product.price?.discountedPrice, "$19.79");
  assert.equal(product.price?.discountText, "Save 67%");
  assert.equal(product.conceptId, "12345");
});

test("getProduct CTA fallback ignores a related product whose id contains the requested id", async () => {
  const productId = "UP0000-PPSA00000_00-EXAMPLE";
  const fragment = (cache: object) => ({
    text: `<script type="application/json">${JSON.stringify({ cache })}</script>`,
  });

  globalThis.fetch = async () =>
    storePage({
      props: {
        apolloState: {
          [`Product:${productId}:en-us`]: {
            __typename: "Product",
            id: productId,
            name: "Example Game",
          },
        },
        pageProps: {
          batarangs: {
            cta: fragment({
              [`GameCTA:ADD_TO_CART:${productId}-DELUXE-U001:OUTRIGHT`]: {
                __typename: "GameCTA",
                price: { discountedPrice: "$99.99" },
              },
              [`GameCTA:ADD_TO_CART:${productId}-U001:OUTRIGHT`]: {
                __typename: "GameCTA",
                price: { discountedPrice: "$19.79" },
              },
            }),
          },
        },
      },
    });

  const product = await new PsnStore("en-us").getProduct(productId);
  assert.equal(product.price?.discountedPrice, "$19.79");
});

test("getProduct omits the rating when the micro-frontend payload is absent", async () => {
  globalThis.fetch = async () =>
    storePage({
      props: {
        apolloState: { "Product:UP0000-PPSA00000_00-EXAMPLE": productEntity },
        pageProps: {},
      },
    });

  const store = new PsnStore("en-us");
  const product = await store.getProduct("UP0000-PPSA00000_00-EXAMPLE");
  assert.equal(product.starRating, undefined);
});

test("search returns the products in the store's search results", async () => {
  const requests: ReturnType<typeof graphqlRequest>[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(graphqlRequest(input, init));
    return Response.json({
      data: {
        universalSearch: {
          __typename: "UniversalSearchResponse",
          pageInfo: { totalCount: 2, offset: 0, size: 24, isLast: true },
          results: [
            productEntity,
            // A game listed before it has a product to buy.
            { __typename: "Concept", id: "123", name: "Ignored Concept" },
          ],
        },
      },
    });
  };

  const store = new PsnStore("en-us");
  const results = await store.search("example game");

  assert.equal(results.length, 1);
  assert.equal(results[0].productId, "UP0000-PPSA00000_00-EXAMPLE");
  assert.equal(results[0].price?.discountedPrice, "$19.79");
  const [request] = requests;
  assert.equal(request.operationName, "getSearchResults");
  assert.deepEqual(request.variables, {
    searchTerm: "example game",
    pageSize: 24,
    pageOffset: 0,
    nextCursor: "",
  });
  assert.deepEqual(request.extensions, {
    persistedQuery: {
      version: 1,
      sha256Hash:
        "4df6284f982e57bec70f23c77e2c219dc792eb19af7fb3d3a81767aa3f1958aa",
    },
  });
  assert.equal(request.headers.get("x-psn-store-locale-override"), "en-us");
});

test("search returns an empty list when nothing matches", async () => {
  globalThis.fetch = async () =>
    Response.json({ data: { universalSearch: { results: [] } } });

  assert.deepEqual(await new PsnStore().search("zzzz"), []);
});

test("getProduct requests the product page for the configured locale", async () => {
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return storePage({
      props: { apolloState: { "Product:P": { ...productEntity, id: "P" } } },
    });
  };

  await new PsnStore("de-de").getProduct("P");
  assert.equal(requestedUrl, "https://store.playstation.com/de-de/product/P");
});

test("a missing __NEXT_DATA__ blob raises a 'layout may have changed' error", async () => {
  globalThis.fetch = async () =>
    new Response("<html><body>no embedded data here</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });

  const store = new PsnStore("en-us");
  await assert.rejects(store.getProduct("anything"), (error: unknown) => {
    assert.ok(error instanceof PsnStoreError);
    assert.match(error.message, /store layout may have changed/);
    return true;
  });
});

test("a non-OK store response raises a PsnStoreError carrying the status", async () => {
  globalThis.fetch = async () => new Response("nope", { status: 503 });

  const store = new PsnStore("en-us");
  for (const request of [
    () => store.getCategoryGrid("cat-1", 1),
    () => store.search("anything"),
    () => store.getProduct("anything"),
  ]) {
    await assert.rejects(request(), (error: unknown) => {
      assert.ok(error instanceof PsnStoreError);
      assert.equal(error.status, 503);
      return true;
    });
  }
});

test("getCategoryGrid reports the store's own reason for a failed query", async () => {
  // GraphQL reports an unknown category, or a page past the end, with HTTP 200.
  globalThis.fetch = async () =>
    Response.json({
      errors: [
        { message: "Category ID cat-1 was not found" },
        { message: "" },
        {},
      ],
      data: { categoryGridRetrieve: null },
    });

  await assert.rejects(
    new PsnStore().getCategoryGrid("cat-1", 1),
    (error: unknown) => {
      assert.ok(error instanceof PsnStoreError);
      assert.equal(
        error.message,
        "PlayStation Store categoryGridRetrieve query failed: " +
          "Category ID cat-1 was not found",
      );
      assert.equal(error.status, undefined);
      return true;
    },
  );
});

test("a query hash the store has retired is reported as needing an update", async () => {
  globalThis.fetch = async () =>
    Response.json({ message: "Query 88c0 not whitelisted" }, { status: 400 });

  for (const request of [
    () => new PsnStore().getCategoryGrid("cat-1", 1),
    () => new PsnStore().search("anything"),
  ]) {
    await assert.rejects(request(), (error: unknown) => {
      assert.ok(error instanceof PsnStoreError);
      assert.equal(error.status, 400);
      assert.match(
        error.message,
        /failed with HTTP 400: Query 88c0 not whitelisted\. The store has changed this query, so psn-mcp needs updating\.$/,
      );
      return true;
    });
  }
});

test("getCategoryGrid errors clearly when no grid is present", async () => {
  globalThis.fetch = async () =>
    Response.json({ data: { categoryGridRetrieve: null } });

  const store = new PsnStore("en-us");
  await assert.rejects(
    store.getCategoryGrid("cat-1", 1),
    /No category grid found/,
  );

  globalThis.fetch = async () => Response.json({});
  await assert.rejects(
    store.getCategoryGrid("cat-1", 1),
    /categoryGridRetrieve query returned no data/,
  );
});

test("getDeals enriches items with star ratings and tolerates rating failures", async () => {
  const grid = {
    data: {
      categoryGridRetrieve: {
        __typename: "CategoryGrid",
        pageInfo: { totalCount: 2 },
        products: [
          { ...productEntity, id: "HAS-RATING", name: "Rated Game" },
          { ...productEntity, id: "NO-RATING", name: "Unrated Game" },
        ],
      },
    },
  };
  const ratedProduct = {
    props: {
      apolloState: {
        "Product:HAS-RATING": {
          ...productEntity,
          id: "HAS-RATING",
          name: "Rated Game",
        },
      },
      pageProps: {
        batarangs: {
          "star-rating": {
            text: `<script type="application/json">${JSON.stringify({
              cache: {
                "Product:HAS-RATING": {
                  __typename: "Product",
                  id: "HAS-RATING",
                  starRating: { averageRating: 4.2, totalRatingsCount: 500 },
                },
              },
            })}</script>`,
          },
        },
      },
    },
  };

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (isGraphql(input)) return Response.json(grid);
    if (url.includes("/product/HAS-RATING")) return storePage(ratedProduct);
    // The second product's page fails; getDeals should keep the deal anyway.
    return new Response("boom", { status: 500 });
  };

  const store = new PsnStore("en-us");
  const deals = await store.getDeals(1, true, "cat-1");
  assert.equal(deals.items.length, 2);
  assert.equal(deals.items[0].productId, "HAS-RATING");
  assert.equal(deals.items[0].starRating?.averageRating, 4.2);
  assert.equal(deals.items[1].productId, "NO-RATING");
  assert.equal(deals.items[1].starRating, undefined);
});

/** A product page whose price lives on the call-to-action entities given. */
function productPageWithCtas(productId: string, ctas: Record<string, object>) {
  const cache = {
    ...Object.fromEntries(
      Object.entries(ctas).map(([key, price]) => [
        key,
        { __typename: "GameCTA", price },
      ]),
    ),
  };
  return storePage({
    props: {
      apolloState: {
        [`Product:${productId}:en-us`]: {
          __typename: "Product",
          id: productId,
          name: "Example Game",
        },
      },
      pageProps: {
        batarangs: {
          cta: {
            text: `<script type="application/json">${JSON.stringify({ cache })}</script>`,
          },
        },
      },
    },
  });
}

const CATALOG_OFFER = {
  basePrice: "$59.99",
  discountedPrice: "Included",
  displayDiscountText: "Included",
  serviceBranding: ["PS_PLUS"],
  isFree: true,
  isTiedToSubscription: true,
};
const PURCHASE_PRICE = {
  basePrice: "$59.99",
  discountedPrice: "$59.99",
  displayDiscountText: null,
  serviceBranding: ["NONE"],
  isFree: false,
  isTiedToSubscription: false,
};

test("getProduct reports what buying a game costs when a subscription offer is listed first", async () => {
  const productId = "UP0000-PPSA00000_00-EXAMPLE";
  globalThis.fetch = async () =>
    productPageWithCtas(productId, {
      [`GameCTA:UPSELL_PS_PLUS_GAME_CATALOG:ADD_TO_CART:${productId}-U002:SUB001`]:
        CATALOG_OFFER,
      [`GameCTA:ADD_TO_CART:ADD_TO_CART:${productId}-U002:OUTRIGHT`]:
        PURCHASE_PRICE,
    });

  const product = await new PsnStore("en-us").getProduct(productId);

  assert.deepEqual(product.price, {
    basePrice: "$59.99",
    discountedPrice: "$59.99",
    discountText: undefined,
    isFree: false,
    isTiedToSubscription: false,
  });
  assert.deepEqual(product.subscriptionOffer, {
    basePrice: "$59.99",
    discountedPrice: "Included",
    discountText: "Included",
    isFree: true,
    isTiedToSubscription: true,
    serviceBranding: ["PS_PLUS"],
  });
});

test("getProduct reports no subscription offer for a product without one", async () => {
  const productId = "UP0000-PPSA00000_00-EXAMPLE";
  globalThis.fetch = async () =>
    productPageWithCtas(productId, {
      [`GameCTA:ADD_TO_CART:ADD_TO_CART:${productId}-U002:OUTRIGHT`]:
        PURCHASE_PRICE,
    });

  const product = await new PsnStore("en-us").getProduct(productId);

  assert.equal(product.price?.discountedPrice, "$59.99");
  assert.equal("subscriptionOffer" in product, false);
});

test("getProduct reports a subscription's price as the price when the page lists no other", async () => {
  const productId = "UP0000-PPSA00000_00-EXAMPLE";
  globalThis.fetch = async () =>
    productPageWithCtas(productId, {
      [`GameCTA:UPSELL_PS_PLUS_GAME_CATALOG:ADD_TO_CART:${productId}-U002:SUB001`]:
        CATALOG_OFFER,
    });

  const product = await new PsnStore("en-us").getProduct(productId);

  assert.equal(product.price?.discountedPrice, "Included");
  assert.equal(product.price?.isTiedToSubscription, true);
  assert.equal("subscriptionOffer" in product, false);
});

test("a store price names the service it depends on, and none when open to everyone", async () => {
  const membersPrice = {
    basePrice: "$14.99",
    discountedPrice: "$7.49",
    discountText: "-50%",
    isFree: false,
    isTiedToSubscription: false,
    serviceBranding: ["PS_PLUS"],
  };
  globalThis.fetch = async () =>
    Response.json({
      data: {
        categoryGridRetrieve: {
          products: [
            { ...productEntity, id: "MEMBERS", price: membersPrice },
            {
              ...productEntity,
              id: "EVERYONE",
              price: { ...membersPrice, serviceBranding: ["NONE"] },
            },
          ],
        },
      },
    });

  const { items } = await new PsnStore("en-us").getCategoryGrid("cat-1");

  assert.deepEqual(items[0].price, membersPrice);
  const { serviceBranding: _, ...openPrice } = membersPrice;
  assert.deepEqual(items[1].price, openPrice);
});
