<div align="center">

# 🎮 psn-mcp

**A [Model Context Protocol](https://modelcontextprotocol.io) server for the PlayStation Network**

Let MCP clients like Claude look up PSN profiles, friends, online presence,
trophies, purchased games, play history, your wishlist, and store deals — in
plain language.

<br />

[![npm version](https://img.shields.io/npm/v/psn-mcp?color=0070d1&label=npm)](https://www.npmjs.com/package/psn-mcp)
[![npm downloads](https://img.shields.io/npm/dm/psn-mcp?color=0070d1)](https://www.npmjs.com/package/psn-mcp)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A526.15.1-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![MCP](https://img.shields.io/badge/MCP-server-000000)](https://modelcontextprotocol.io)

<br />

<img src=".github/assets/demo.gif" width="800" alt="An MCP client using psn-mcp: it asks which Astro Bot trophies are still missing, which friends are online, and which top-rated games are on sale, and each answer comes back from one or two tool calls." />

</div>

---

The PSN API layer is written from scratch in TypeScript on Node's built-in
`fetch` — no PSN client dependencies. It authenticates the same way the official
PlayStation mobile app does and talks directly to Sony's mobile and web APIs.

## ✨ Highlights

- 🧑‍🤝‍🧑 **Profiles & friends** — look up any player, resolve friends lists to full profiles
- 🟢 **Live presence** — see which friends are online, on which platform, and what they're playing, in one call
- 🏆 **Trophies** — levels, tiers, per-game progress, and what's left to earn in a game with names and global rarity, in one call
- 📅 **Recent trophies** — what a player earned lately across all their games, newest first, in one call
- 🥇 **Closest platinums** — which platinums you are nearest to across all your games, and how rare what's left is, in one call
- 🤝 **Trophy comparison** — which trophies each of two players has in a game that the other lacks
- ⏱️ **Play history** — PS4/PS5 games with play counts and total durations
- 🎮 **Shared games** — compare your play time with a friend's across games you've both played
- 🔎 **Game lookup** — find a game by name and get its ids, play time, and trophy progress, in one call
- 🎮 **Purchased library** — digital PS4/PS5 games, including unplayed titles, with artwork and license metadata
- 🗂️ **Backlog** — the games you own and have never played, newest or best rated first
- 💝 **Wishlist** — your store wishlist with current prices, and what on it is on sale
- 🛒 **Store** — deals, prices, discounts, and review scores, **no PSN account required**
- 🔒 **Zero client deps** — pure TypeScript on Node `fetch`, credentials stored owner-only

## 📦 Requirements

- Node.js 26.15.1+
- A PlayStation Network account (not needed for the store tools)

## 🚀 Usage with an MCP client

No installation needed — run it with `npx`. Add to your client's MCP
configuration (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "psn": {
      "command": "npx",
      "args": ["-y", "psn-mcp"]
    }
  }
}
```

Or for Claude Code:

```sh
claude mcp add psn -- npx -y psn-mcp
```

## 🔑 Signing in

The MCP server can automate NPSSO capture through an isolated browser profile:

1. Start the MCP server without `PSN_NPSSO`.
2. Call the `psn_begin_login` tool.
3. Sign in to PlayStation in the browser window it opens.
4. Call the `psn_complete_login` tool.

`psn_complete_login` reads the PlayStation `npsso` browser cookie, verifies it,
and stores it in `~/.config/psn-mcp/credentials.json` with owner-only file
permissions. Future server starts use the stored token automatically. Set
`PSN_NPSSO_FILE` to choose a different credential file. If the server stops
before the login is complete, it closes the browser and deletes its profile.

<details>
<summary><strong>Manual NPSSO setup</strong> (if browser automation is unavailable)</summary>

<br />

1. Sign in at [playstation.com](https://www.playstation.com).
2. In the same browser, open <https://ca.account.sony.com/api/v1/ssocookie>.
3. Copy the 64-character `npsso` value from the JSON response into `PSN_NPSSO`.

</details>

The server exchanges the NPSSO for an OAuth access token on first use and
refreshes it automatically. NPSSO tokens expire after about two months; when
tools start failing with an auth error, run the login flow again.

> [!NOTE]
> This uses your personal account session. What you can see (other users'
> friends, presence, play history) is governed by normal PSN privacy settings.

## 🧰 Tools

| Tool                        | Description                                                          |
| --------------------------- | -------------------------------------------------------------------- |
| `psn_auth_status`           | Whether PSN credentials are configured or login is in progress       |
| `psn_begin_login`           | Open the browser-based PSN login helper                              |
| `psn_complete_login`        | Capture and save the NPSSO token from the login helper               |
| `psn_cancel_login`          | Close the login helper without saving credentials                    |
| `psn_get_profile`           | Profile for a user: online id, about-me, avatars, PS Plus status     |
| `psn_search_players`        | Search PSN players by name; returns online ids and account ids       |
| `psn_get_friends`           | A user's friends list, resolved to profiles                          |
| `psn_get_presence`          | Online status, current platform, and the game being played           |
| `psn_get_friends_presence`  | Which friends are online, on which platform, and what they play      |
| `psn_find_game`             | Find a user's game by name: ids, play time, and trophy progress      |
| `psn_get_trophy_summary`    | Trophy level, tier, and total trophy counts                          |
| `psn_get_trophy_titles`     | Games with trophy progress, most recently played first               |
| `psn_get_title_trophies`    | Full trophy list defined for a game (names, types, groups)           |
| `psn_get_earned_trophies`   | Which trophies a user earned in a game, with timestamps and rarity   |
| `psn_get_trophy_progress`   | What a user has left to earn in a game, with names and rarity        |
| `psn_get_recent_trophies`   | Trophies a user earned lately across all games, newest first         |
| `psn_get_closest_platinums` | Platinums a user is closest to, with what is left and how rare it is |
| `psn_compare_trophies`      | Trophies each of two users has in a game that the other lacks        |
| `psn_get_played_games`      | Played PS4/PS5 games with play time, latest or most played first     |
| `psn_get_shared_games`      | Games two players have both played, with each player's play time     |
| `psn_get_purchased_games`   | Your digital PS4/PS5 library with artwork and entitlement metadata   |
| `psn_get_backlog`           | Games you own but have never played, newest or best rated first      |
| `psn_get_wishlist`          | Your store wishlist with current prices and what is on sale          |
| `psn_get_store_deals`       | Games on sale, with prices, discounts, and (optional) star ratings   |
| `psn_get_store_product`     | Store product details: price, discount, and community star rating    |
| `psn_search_store`          | Search the store catalog by name, with current prices                |

Every user-scoped tool accepts `"me"` (the authenticated account), a PSN online
id (username), or a numeric account id — online ids are resolved automatically.

Every tool except the three login steps (`psn_begin_login`,
`psn_complete_login`, `psn_cancel_login`) only reads and is annotated
read-only, so a client that asks before running a tool that might change
something can run these without asking. The server also sends usage
instructions when a client connects: what it covers, that a question about one
game starts with `psn_find_game`, and how to sign in.

`psn_get_friends_presence` checks a whole friends list at once and returns only
the friends who are online, including those signed in to the PlayStation App
alone. Each entry carries the same presence fields as `psn_get_presence`.
`checkedCount` is the number of friends examined, `onlineCount` how many were
online, and `presenceUnavailableCount` how many share no presence with you.
Up to 500 friends are checked per call; pass the returned `nextOffset` as
`offset` for longer lists. Set `onlineOnly: false` to return every friend
checked, online first, with last-online dates. That mode looks up a profile for
each friend, so pass a smaller `limit`.

`psn_find_game` looks a game up by name, so a question about one game does not
start with paging through a list for its id. It searches the user's whole play
history and trophy list and returns only the matches, each with the `titleId`
and the `npCommunicationId` and `npServiceName` the other tools take, along
with play time and trophy progress. Matching ignores case, accents, and
punctuation, and every word of the query must appear in the name: `spiderman 2`
finds "Marvel's Spider-Man™ 2". An exact name comes first, then names
containing the query as a phrase, then the rest, most recently played first
within each. Up to 10 games are returned by default (`limit`, at most 50), and
`truncated` says when more matched. A game from the play history lists its
`trophySets`; one found only in the trophy list, such as a PS3 or PS Vita game,
has no `titleId` or play time. `playedGamesChecked` and `trophyTitlesChecked`
are the number of entries searched. If privacy settings hide one of the two
lists, the other is still searched and `playedGamesError` or
`trophyTitlesError` says which was unavailable. Only games the user has played
or has trophies in are found; use `psn_search_store` for the store catalog.

Set `includePurchased: true` to search your purchased library as well, which
answers "do I own this?" for games you have never started. A game found only
there has a `titleId` and its `purchased` entries, each with the store
`productId`, platform, and membership; a played game gains the same entries,
and the library's own name for it, such as an edition, also counts as a match.
`purchasedGamesChecked` is the number of library entries searched. The library
is the authenticated account's, so this works only with `user: "me"`.

`psn_get_purchased_games` accesses only the authenticated account and has no
`user` parameter. It returns digital library entitlements, including unplayed
games and potentially free or PS Plus titles, rather than a payment history or
physical-disc collection. Metadata includes names, platforms, artwork, product,
title and entitlement ids, and available active/downloadable/pre-order flags
and membership information. It does not report purchase prices or dates.

Purchased games default to active PS4/PS5 licenses, ordered by activation date
(newest first). Use `platform: ["ps5"]` to filter platforms, `isActive: false`
for inactive licenses, or `membership: "PS_PLUS"` for PS Plus entitlements.
`membership: "NONE"` selects entitlements not from PS Plus, including free titles;
it does not mean paid purchases. Omit `membership` to include all membership types.
Use `sortDirection: "asc"` for oldest first.
Pages accept `limit` (1–100, default 50) and `offset` (default 0). Pass the
returned `nextOffset` as `offset` until it is absent. The `NONE` filter may scan
several library pages per call. Its offsets count matching entitlements, and its
`totalItemCount` and `pageInfo` are returned only when the scan reaches the end
and the filtered total is known. For other membership selections, pagination and
totals come from Sony; when Sony omits `pageInfo`, a full final page can be
followed by an empty page.

Play time is included by default: `playDuration` (an ISO 8601 duration such as
`PT12H30M`), `playCount`, `firstPlayedDateTime`, and `lastPlayedDateTime` where
PSN provides them. This may require several play-history requests per
purchased-library page; set `includePlayTime: false` to skip them. Games are
matched by exact title ID, keeping PS4/PS5 versions separate. Missing fields mean no matching
data was available, not zero time played. If the lookup fails, the library
still returns with a `playTimeError` explaining why play time is unavailable.

`psn_get_played_games` lists a play history, most recently played first. Each
game has its `titleId`, `playCount`, `playDuration`, first and last played
dates, `genres`, one image, and a `conceptId`, which a game's PS4 and PS5
versions share. The rest of the store artwork and the game's name in other
languages, which PSN sends with every entry, are left out to keep the list
small; `localizedName` is there only when it differs from `name`.

Set `sortBy: "playTime"` for the games played the longest. PSN lists a play
history by when each game was last played, so this reads all of it, and `limit`
and `offset` then page through the ranking. PSN also times each version of a
game separately, such as its PS4 and PS5 releases. Here they count as one game:
its play time and play count are the totals, and `versions` lists each one's
share.

`psn_get_shared_games` compares two players' full play histories. Pass
`otherUser` as a PSN online id or account id. `user` defaults to `"me"`.
Each game shows both players' play time, last play date, and `versions` with
each title id and platform category. Games match by `conceptId` across versions
or by exact `titleId` when PSN leaves out the concept. Both histories must be
visible to you. A match alone can't tell you whether you played together,
still own the game, or can play it online.

The default `sortBy: "recent"` uses the earlier of the two last play dates,
so games both players played recently come first. Set
`sortBy: "combinedPlayTime"` for the longest total play time across both
players. If PSN omits a version's play time, the affected player's total and
`combinedPlayDuration` are omitted. Games missing the value used for sorting
come last. `sharedCount` covers all matches, `limit` caps the list (25 by
default, up to 500), and `truncated` tells you if any were left out.

For PS5 titles pass `npServiceName: "trophy2"`; for PS4 and earlier use
`"trophy"`. `psn_find_game` and `psn_get_trophy_titles` report the right value
per game.

`psn_get_trophy_progress` answers "what do I have left in this game?" in one
call. It merges each trophy's name, description, type, and global rarity with
whether and when the user earned it. Identify the game by `titleId`, as returned
by `psn_find_game`, `psn_get_played_games`, `psn_get_purchased_games`, and
presence, or by `npCommunicationId` with `npServiceName`. By default it lists the trophies still
to earn, most commonly earned first; pass `status: "earned"` for earned trophies,
newest first, or `status: "all"` for the whole list. `earnedCount`,
`trophyCount`, the per-type counts, and the per-group counts in `trophyGroups`
cover every trophy in the requested group, whichever ones are listed. Pass
`trophyGroupId: "default"` to look at the base game alone, which is what the
platinum requires. PSN maps a `titleId` to its trophies only once the account
has played the game. A game with several trophy sets, such as a collection, is
reported as an error that lists them, so one can be picked by
`npCommunicationId`.

`psn_get_recent_trophies` answers "what have I earned lately?" across all
games, which PSN has no list for. It reads the games whose trophies changed in
the last `days` days (7 by default, at most 365) and returns the trophies
earned in that time, newest first, each with its name, description, type,
global rarity, and game. `earnedCount`, the per-type counts, and the per-game
counts in `games` cover every trophy earned in that time, while `limit` (25 by
default, at most 100) caps the list and `truncated` says when it did. Each
game read costs a request, and one more if any of its trophies are listed, so
at most the 50 most recently active games are read; `gamesNotChecked` reports
any left out, which a smaller `days` avoids, and `gamesUnavailable` any PSN
would not report on.

`psn_get_closest_platinums` answers "which platinum should I finish?" across
all games. A platinum takes only the base game's trophies, while the `progress`
PSN reports counts add-ons too, so a game at 60% can be two trophies away. For
each game it returns `trophiesLeft` out of `trophiesRequired`, neither counting
the platinum itself, along with the rarest trophy left and
`platinumEarnedRate`, the share of players who earned the platinum. Games are
listed fewest trophies left first; set `sortBy: "rarity"` to put the easiest
first instead, judged by the rarest trophy left, which can favor a game you
have barely started. Games you have earned no trophy in are left out.

`unfinishedCount` covers every platinum in reach, while `limit` (10 by default,
at most 50) caps the list and `truncated` says when it did. Games without
add-ons can be ranked from the trophy list alone, so by default only those that
make the list are read, plus every game with add-ons. Sorting by rarity reads
all of them, which takes about 10 seconds for 200 games, the most read in one
call. `gamesNotChecked` counts any left out that could have made the list, and
`gamesUnavailable` any PSN would not report on. `psn_get_trophy_progress` with
`trophyGroupId: "default"` lists everything left in one of the games.

`psn_compare_trophies` sets two players side by side in one game. `user` is
the authenticated account by default and `otherUser` the player to compare
with; the game is identified as for `psn_get_trophy_progress`. It returns the
trophies each has earned that the other has not, `earnedOnlyByUser` and
`earnedOnlyByOtherUser`, most commonly earned first, along with each player's
earned counts and how many trophies both or neither have. Both players need a
trophy record in the same trophy set, and a game's PS4 and PS5 versions have
separate sets, so a player with no record is reported as an error that names
them. The other player's trophies must be visible to you.

`psn_get_backlog` lists the games in your digital library that you have never
played, newest first. Set `sortBy: "rating"` to rank all of them by the store's
community star rating instead; that costs a request per game, so it can take
half a minute for a library of hundreds. `unplayedCount` covers every match,
while `limit` (25 by default, at most 500) caps the list and `truncated` says
when it did. `platform` and `membership` narrow it as in
`psn_get_purchased_games`.

A game counts as played if any version of it is in your play history, so
finishing it on PS5 also covers a PS4 copy, or if it is in your trophy list,
which covers games played on a PS Vita. Versions PSN does not link are matched
by name, so a remake that shares its original's exact name counts as the same
game. Unplayed copies of one game are listed together under `copies`. The
library also holds demos, betas, and apps, and PSN does not mark them; the
`type` that comes with a rating, such as `DEMO`, tells some of them apart. Games
played on another account or only on disc are outside what it can see. If the
play history cannot be read, the tool fails rather than call every game
unplayed.

Ratings are looked up in your account's own store region, whatever
`PSN_STORE_LOCALE` is set to. A game the store no longer sells usually has none
and comes last. `ratedCount` is how many have one. Up to 500 games are rated per
call: `ratingsNotChecked` counts any left out, and `ratingsError` says why if
requests failed.

`psn_get_wishlist` lists the authenticated account's store wishlist with
current prices, in the same shape as the store tools: `productId`, name, type,
platforms, and price. `totalItemCount` and `onSaleCount` cover the whole
wishlist; set `onSaleOnly: true` to list only what is discounted right now. A
price with `serviceBranding`, such as `PS_PLUS`, is for members of that
service. Prices and text come in the account's own store region and language,
whatever `PSN_STORE_LOCALE` is set to. A game with no product to buy yet has a
`conceptId` in place of a `productId`, and an item the store cannot price has
no `price`. `psn_get_store_product` looks a `productId` up in the
`PSN_STORE_LOCALE` region, so set that to your account's region if it cannot
find a wishlisted product. Like `psn_get_purchased_games`, it has no `user`
parameter.

The three `store` tools browse the public PlayStation Store and need **no PSN
account**. Set `PSN_STORE_LOCALE` (e.g. `en-gb`, `de-de`, `ja-jp`) to change the
store region and currency; the default is `en-us`. In `psn_get_store_product`,
`price` is what buying the product costs. A game that a subscription also
offers, such as one in the PlayStation Plus catalog, lists that separately as
`subscriptionOffer`.

## 💬 Examples

Once the server is connected, just ask in natural language. Some prompts and the
tools they exercise:

#### 🟢 Presence and friends

> _"Is anyone on my friends list online right now? What are they playing?"_

Calls `psn_get_friends_presence`, which reports who is online, on which
platform, and in what game.

> _"Which of my friends haven't been online in over a year?"_

Calls `psn_get_friends_presence` with `onlineOnly: false` and compares each
friend's `lastOnlineDate`.

> _"Look up the profile for online id `Hakoom`."_

Calls `psn_get_profile` with `user: "Hakoom"` — any tool that takes a `user`
accepts `"me"`, an online id, or a numeric account id.

#### 🏆 Trophies

> _"What's my trophy level, and what game did I most recently earn trophies
> in?"_

Calls `psn_get_trophy_summary` and `psn_get_trophy_titles` (most recently played
first).

> _"Which trophies am I still missing in Astro Bot, and how rare are they?"_

Finds the game with `psn_find_game` (getting its `titleId`), then calls
`psn_get_trophy_progress`, which lists the unearned trophies with their names,
descriptions, and global rarity.

> _"How close am I to the platinum in the game I'm playing right now?"_

Calls `psn_get_presence` for the current game's title id, then
`psn_get_trophy_progress` with that `titleId` and `trophyGroupId: "default"`.

> _"What trophies did I earn this week?"_

Calls `psn_get_recent_trophies`, which lists them newest first with the game
each is from, and counts them per game.

> _"Which platinum am I closest to, and which one would be easiest?"_

Calls `psn_get_closest_platinums`, which ranks unfinished games by trophies
left, and again with `sortBy: "rarity"` for the easiest.

> _"Which trophies does my friend have in Elden Ring that I don't?"_

Finds the game with `psn_find_game`, then calls `psn_compare_trophies` with the
friend as `otherUser`; `earnedOnlyByOtherUser` is the answer.

#### ⏱️ Play history

> _"How many hours have I put into my ten most-played games?"_

Calls `psn_get_played_games` with `sortBy: "playTime"` and `limit: 10`.

> _"Which five games have Alex and I spent the most time on between us?"_

Calls `psn_get_shared_games` with `otherUser: "Alex"`,
`sortBy: "combinedPlayTime"`, and `limit: 5`.

> _"How long have I played Elden Ring, and how far am I through its trophies?"_

Calls `psn_find_game` with `query: "elden ring"`, which returns the game's play
time and trophy progress together.

#### 🎮 Purchased games

> _"List the PS5 games in my digital library, including games I haven't played."_

Calls `psn_get_purchased_games` with `platform: ["ps5"]`, following `nextOffset`
to retrieve more pages. Each entry includes its available game and license
metadata. Use its `productId` with `psn_get_store_product` for current store
prices and ratings (these are not the original purchase price).

> _"List my purchased games with the time I've spent playing each one."_

Calls `psn_get_purchased_games`, which includes play time by default.

> _"Do I own Final Fantasy VII Rebirth?"_

Calls `psn_find_game` with `includePurchased: true`, which finds the game in
the library even if it was never started.

> _"What do I own but have never played? Show me the best rated first."_

Calls `psn_get_backlog` with `sortBy: "rating"`.

#### 💝 Wishlist

> _"Is anything on my wishlist on sale right now?"_

Calls `psn_get_wishlist` with `onSaleOnly: true`, which returns the discounted
items with their base and sale prices.

#### 🛒 Store (no PSN account needed)

> _"Give me the top 10 games currently on sale based on review score."_

Calls `psn_get_store_deals` with `includeRatings: true` and ranks by
`starRating.averageRating`.

> _"Is Elden Ring discounted right now? What do reviewers rate it?"_

Calls `psn_search_store` with `query: "Elden Ring"`, then
`psn_get_store_product` for the price, discount, and star-rating breakdown.

## 🏗️ Architecture

```
src/
  index.ts        Entry point: stdio MCP server wiring
  server.ts       MCP server factory and protocol-version settings
  tools/          MCP tool schemas, handlers, and registration by domain
    index.ts      Registers each group in the order clients see it
    common.ts     Shared parameters, annotations, and result handling
    players.ts    Resolves two distinct accounts for comparisons
    library.ts    Game name matching and purchase summaries
    trophies/     Trophy lists, progress, comparisons, recent trophies, and platinums
  psn/
    auth.ts       NPSSO -> OAuth code -> access token exchange, auto-refresh
    http.ts       Authenticated JSON client for Sony's mobile and web APIs
    timeout.ts    Time limit for requests to Sony
    api.ts        Typed endpoint wrappers (profiles, trophies, game libraries, wishlist)
    store.ts      Public store catalog: deals, search, prices, star ratings
    types.ts      PSN API response types
```

Each tool's description, Zod schema, and handler live together. Related tools
share a module, such as `play-history.ts` for played and shared games. The
unit tests in `src/__tests__/` follow the same grouping. `protocol.test.ts`
checks the tools through the MCP server.

The store module needs no authentication and reads the public store the way
its own pages do. Deals and search come from the store's GraphQL API, which
only runs Sony's whitelisted queries and takes them by the hash of their text.
Product details and star ratings come from the Apollo state and micro-frontend
payloads the store server-renders into each product page's `__NEXT_DATA__`
blob. Both are coupled to the store: a retired query hash or a changed page
structure is returned as a tool error.

The purchased library, the wishlist, and the backlog's star ratings use the
authenticated web GraphQL API's persisted `getPurchasedGameList`,
`storeRetrieveWishlist`, and `wcaProductStarRatingRetrive` queries. Like the
other undocumented endpoints, their query hashes and response shapes may
change; a retired hash and other GraphQL failures are returned as tool errors.

Authentication is lazy: the server starts and lists tools without credentials;
the token exchange happens on the first tool call. Access tokens are refreshed
ahead of expiry, falling back to a full NPSSO re-exchange if the refresh token
has expired.

A request to PSN gets 30 seconds to answer. One that fails on a server error or
a dropped connection is tried up to twice more, so a single hiccup does not fail
a tool that makes many requests. Throttling (HTTP 429) is reported right away,
and once a tool call has failed it starts no more requests.

## ⚠️ Disclaimer

This project uses undocumented PSN endpoints and is not affiliated with or
endorsed by Sony Interactive Entertainment. Use at your own risk.

<div align="center">
<br />
<sub>Licensed under <a href="./LICENSE">MIT</a></sub>
</div>
