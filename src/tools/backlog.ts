import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import { mapWithConcurrency } from "../psn/concurrency.js";
import type {
  PlayedGame,
  ProductRating,
  PurchasedGame,
  TrophyTitle,
} from "../psn/types.js";
import { handle, READS_PSN, unavailable } from "./common.js";
import { normalizeGameName, purchaseSummary } from "./library.js";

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

export function registerBacklogTool(server: McpServer, psn: PsnApi): void {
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
}
