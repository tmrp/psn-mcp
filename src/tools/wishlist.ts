import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import { toStoreItem, type StorePrice } from "../psn/store.js";
import { handle, READS_PSN, withoutUndefined } from "./common.js";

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

export function registerWishlistTool(server: McpServer, psn: PsnApi): void {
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
}
