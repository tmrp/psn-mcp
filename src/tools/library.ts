import type { PurchasedGame } from "../psn/types.js";
import { withoutUndefined } from "./common.js";

/**
 * A game name reduced to lowercase words for matching, without accents,
 * trademark signs, or punctuation: "Marvel’s Spider-Man™ 2" becomes
 * "marvels spider man 2".
 */
export function normalizeGameName(name: string): string {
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

/**
 * A purchased library entry's store product, with its name where that says
 * more than the game's, such as an edition.
 */
export function purchaseSummary(entry: PurchasedGame, gameName: string) {
  return withoutUndefined({
    productId: entry.productId,
    name: entry.name === gameName ? undefined : entry.name,
    platform: entry.platform,
    membership: entry.membership ?? undefined,
  });
}
