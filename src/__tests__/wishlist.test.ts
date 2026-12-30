import { test } from "node:test";
import assert from "node:assert/strict";
import type { WishlistItem } from "../psn/types.js";
import { getWishlist } from "../tools/wishlist.js";

const WISHLIST: WishlistItem[] = [
  {
    __typename: "Product",
    id: "EP0001-PPSA00001_00-0000000000000001",
    name: "Discounted Game",
    platforms: ["PS5"],
    boxArt: { url: "https://img.example/1.png" },
    price: {
      basePrice: "€79,99",
      discountedPrice: "€55,99",
      discountText: "-30%",
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["NONE"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  {
    __typename: "Product",
    id: "EP0002-CUSA00002_00-0000000000000002",
    name: "Full Price Game",
    platforms: ["PS4", "PS5"],
    boxArt: { url: "https://img.example/2.png" },
    price: {
      basePrice: "€29,99",
      discountedPrice: "€29,99",
      discountText: null,
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["NONE"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  {
    __typename: "Product",
    id: "EP0003-PPSA00003_00-0000000000000003",
    name: "Members' Discount Game",
    platforms: ["PS5"],
    boxArt: null,
    price: {
      basePrice: "€14,99",
      discountedPrice: "€7,49",
      discountText: "-50%",
      isFree: false,
      isExclusive: false,
      isTiedToSubscription: false,
      serviceBranding: ["PS_PLUS"],
    },
    localizedStoreDisplayClassification: "Full Game",
  },
  // A game with no product to buy yet, and one the store cannot price.
  { __typename: "Concept", id: "10002684", name: "Unreleased Game" },
  {
    __typename: "Product",
    id: "EP0005-PPSA00005_00-0000000000000005",
    name: "Delisted Game",
    platforms: null,
    price: null,
    localizedStoreDisplayClassification: null,
  },
];

function wishlistStub(items = WISHLIST) {
  return { getWishlist: async () => items } as Parameters<
    typeof getWishlist
  >[0];
}

test("getWishlist returns the wishlist as store items and counts what is on sale", async () => {
  const result = await getWishlist(wishlistStub(), { onSaleOnly: false });

  // Compared as the JSON a client receives, which drops absent fields.
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    totalItemCount: 5,
    onSaleCount: 2,
    items: [
      {
        productId: "EP0001-PPSA00001_00-0000000000000001",
        name: "Discounted Game",
        type: "Full Game",
        platforms: ["PS5"],
        price: {
          basePrice: "€79,99",
          discountedPrice: "€55,99",
          discountText: "-30%",
          isFree: false,
          isTiedToSubscription: false,
        },
        imageUrl: "https://img.example/1.png",
      },
      {
        productId: "EP0002-CUSA00002_00-0000000000000002",
        name: "Full Price Game",
        type: "Full Game",
        platforms: ["PS4", "PS5"],
        price: {
          basePrice: "€29,99",
          discountedPrice: "€29,99",
          isFree: false,
          isTiedToSubscription: false,
        },
        imageUrl: "https://img.example/2.png",
      },
      {
        productId: "EP0003-PPSA00003_00-0000000000000003",
        name: "Members' Discount Game",
        type: "Full Game",
        platforms: ["PS5"],
        price: {
          basePrice: "€14,99",
          discountedPrice: "€7,49",
          discountText: "-50%",
          isFree: false,
          isTiedToSubscription: false,
          serviceBranding: ["PS_PLUS"],
        },
      },
      { conceptId: "10002684", name: "Unreleased Game" },
      {
        productId: "EP0005-PPSA00005_00-0000000000000005",
        name: "Delisted Game",
      },
    ],
  });
  assert.equal(
    "price" in result.items[4],
    false,
    "an unpriced item has no price",
  );
});

test("getWishlist narrows the list to what is on sale, not the counts", async () => {
  const result = await getWishlist(wishlistStub(), { onSaleOnly: true });

  assert.deepEqual(
    result.items.map((item) => item.name),
    ["Discounted Game", "Members' Discount Game"],
  );
  assert.equal(result.totalItemCount, 5);
  assert.equal(result.onSaleCount, 2);
});

test("getWishlist reports an empty wishlist as empty", async () => {
  assert.deepEqual(await getWishlist(wishlistStub([]), { onSaleOnly: true }), {
    totalItemCount: 0,
    onSaleCount: 0,
    items: [],
  });
});
