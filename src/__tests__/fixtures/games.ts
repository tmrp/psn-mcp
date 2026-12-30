import type { PlayedGame, PurchasedGame } from "../../psn/types.js";

export function played(
  titleId: string,
  name: string,
  lastPlayedDateTime: string,
  extra: Partial<PlayedGame> = {},
): PlayedGame {
  return {
    titleId,
    name,
    localizedName: name,
    imageUrl: `https://example.test/${titleId}.png`,
    category: titleId.startsWith("PPSA") ? "ps5_native_game" : "ps4_game",
    playCount: 3,
    firstPlayedDateTime: "2020-01-01T00:00:00Z",
    lastPlayedDateTime,
    playDuration: "PT5H",
    ...extra,
  };
}

export function purchase(
  titleId: string,
  name: string,
  extra: Partial<PurchasedGame> = {},
): PurchasedGame {
  return {
    titleId,
    name,
    platform: titleId.startsWith("PPSA") ? "PS5" : "PS4",
    productId: `EP0001-${titleId}-0000000000000000`,
    entitlementId: `entitlement-${titleId}`,
    membership: "NONE",
    ...extra,
  };
}
