# psn-mcp

## 0.15.1

### Patch Changes

- [#126](https://github.com/tmrp/psn-mcp/pull/126) [`5c766b1`](https://github.com/tmrp/psn-mcp/commit/5c766b17e99332ff66ef9e4c66a3b29ca3e22c78) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#126](https://github.com/tmrp/psn-mcp/issues/126).

## 0.15.0

### Minor Changes

- [#128](https://github.com/tmrp/psn-mcp/pull/128) [`6fbb2fc`](https://github.com/tmrp/psn-mcp/commit/6fbb2fc8f664a2a2af31e782482cc0c4dc5656ef) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_shared_games to compare two players' play histories in one call. Each game shows each player's play time, versions, and last play date. Games both players have played recently come first by default. Set sortBy to combinedPlayTime to rank by the sum of their play times across versions.

## 0.14.1

### Patch Changes

- [#125](https://github.com/tmrp/psn-mcp/pull/125) [`612504e`](https://github.com/tmrp/psn-mcp/commit/612504e6db8864bc32a4728c2ef3f6172b06889e) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#125](https://github.com/tmrp/psn-mcp/issues/125).

## 0.14.0

### Minor Changes

- [#119](https://github.com/tmrp/psn-mcp/pull/119) [`fea8bca`](https://github.com/tmrp/psn-mcp/commit/fea8bca57b42591e5cc3b2f70fdcf3e1bd3a3202) Thanks [@tmrp](https://github.com/tmrp)! - Return tool results as JSON without indentation, which makes them 20 to 40 percent smaller with the same content.

- [#124](https://github.com/tmrp/psn-mcp/pull/124) [`e34255f`](https://github.com/tmrp/psn-mcp/commit/e34255f10c518588e42d28dc5a752aa14d6fb00b) Thanks [@tmrp](https://github.com/tmrp)! - Let psn_get_played_games rank games by play time. With sortBy set to playTime it reads the whole play history and lists the longest played games first, adding up the versions of a game that PSN times separately, such as its PS4 and PS5 releases. Until now only the games on one page could be compared, so a favorite last played long ago was easily missed.

- [#119](https://github.com/tmrp/psn-mcp/pull/119) [`fea8bca`](https://github.com/tmrp/psn-mcp/commit/fea8bca57b42591e5cc3b2f70fdcf3e1bd3a3202) Thanks [@tmrp](https://github.com/tmrp)! - Make psn_get_played_games and psn_get_trophy_titles return far less data. A page of 50 played games was around 390,000 characters, most of it store artwork that PSN sends twice and the game's name in every language. Each played game now has its ids, name, platform category, genres, one image, and play time, and its concept is reduced to conceptId. The trophy list no longer includes trophyTitleIconUrl and platinumTrophyIconUrl.

### Patch Changes

- [#123](https://github.com/tmrp/psn-mcp/pull/123) [`d1faafe`](https://github.com/tmrp/psn-mcp/commit/d1faafe219f844aebaa7fcaae7a103821311e184) Thanks [@tmrp](https://github.com/tmrp)! - Close the login browser and delete its temporary profile when the server stops in the middle of a login. Quitting the MCP client after psn_begin_login used to leave the browser open, possibly signed in to PlayStation, and its profile on disk.

- [#121](https://github.com/tmrp/psn-mcp/pull/121) [`15afabf`](https://github.com/tmrp/psn-mcp/commit/15afabfaa1e20319842150a998f6336e7c9f424e) Thanks [@tmrp](https://github.com/tmrp)! - Handle failed PSN requests better. A request that fails on a server error or a dropped connection is now tried up to twice more, so one hiccup no longer fails a tool that makes many requests, such as psn_get_closest_platinums. Account requests and the sign-in give up after 30 seconds without an answer, where they used to wait indefinitely. A tool call that has failed no longer keeps sending its remaining requests.

## 0.13.0

### Minor Changes

- [#117](https://github.com/tmrp/psn-mcp/pull/117) [`acca24f`](https://github.com/tmrp/psn-mcp/commit/acca24fbad67ed08bf4e9b785a0df1dd04930381) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_closest_platinums to list the platinum trophies a user is closest to earning across all their games, in a single call. Each game comes with how many trophies the platinum still takes, the rarest of them, and the share of players who earned the platinum. Only the base game's trophies count, since a platinum does not need add-ons, so a game whose overall progress looks low can still come first. Games are listed fewest trophies left first, or easiest first with sortBy set to rarity.

## 0.12.0

### Minor Changes

- [#115](https://github.com/tmrp/psn-mcp/pull/115) [`bb5fc77`](https://github.com/tmrp/psn-mcp/commit/bb5fc774359a04dfececf50ea0212e8b23579f18) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_backlog to list the games in the authenticated account's digital library that it has never played, in a single call. A game is left out when any version of it was played, so a PS4 copy of a game finished on PS5 does not show up, and games the play history lacks are recognized by their trophies. Games are listed newest first, or by the store's community star rating with sortBy set to rating, and can be narrowed by platform and PlayStation Plus membership.

## 0.11.0

### Minor Changes

- [#113](https://github.com/tmrp/psn-mcp/pull/113) [`0c4a0d3`](https://github.com/tmrp/psn-mcp/commit/0c4a0d39934d05d5d0153eada296cc43d3843afb) Thanks [@tmrp](https://github.com/tmrp)! - Raise the minimum Node.js version to 26.15.1, the current LTS release. Node.js 24 is no longer tested or supported.

## 0.10.0

### Minor Changes

- [#110](https://github.com/tmrp/psn-mcp/pull/110) [`769fd7b`](https://github.com/tmrp/psn-mcp/commit/769fd7b67283f3d3e1a22aa7e31b8eb5bc5ae0de) Thanks [@tmrp](https://github.com/tmrp)! - Send server instructions when a client connects. They say what the server covers, that a question about one game starts with psn_find_game, that the store tools work without signing in, and how to sign in when a tool reports a missing or expired NPSSO token. Clients that load tool definitions on demand show a model only the tool names until it looks one up, so until now nothing told it when to reach for this server or where to start.

- [#110](https://github.com/tmrp/psn-mcp/pull/110) [`769fd7b`](https://github.com/tmrp/psn-mcp/commit/769fd7b67283f3d3e1a22aa7e31b8eb5bc5ae0de) Thanks [@tmrp](https://github.com/tmrp)! - Annotate every tool with MCP tool hints. The 20 tools that only read are marked read-only, so clients that ask before running a tool that might change something no longer need to ask for a trophy or store lookup. psn_begin_login, psn_complete_login, and psn_cancel_login are marked as not read-only and not destructive: they open or close the login browser and save the sign-in token, and change nothing on PSN.

## 0.9.0

### Minor Changes

- [#108](https://github.com/tmrp/psn-mcp/pull/108) [`bb1fcd8`](https://github.com/tmrp/psn-mcp/commit/bb1fcd886a1019b8925769a17cfb3b6e895cfda8) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_compare_trophies to compare two users' trophies in one game. It returns the trophies each has earned that the other has not, with names, descriptions, and global rarity, along with each user's earned counts and how many trophies both or neither have.

- [#108](https://github.com/tmrp/psn-mcp/pull/108) [`bb1fcd8`](https://github.com/tmrp/psn-mcp/commit/bb1fcd886a1019b8925769a17cfb3b6e895cfda8) Thanks [@tmrp](https://github.com/tmrp)! - Let psn_find_game search the purchased library too. With includePurchased set, a game that was bought and never started is found, and each match carries its store product id, so "do I own this?" takes one call.

- [#108](https://github.com/tmrp/psn-mcp/pull/108) [`bb1fcd8`](https://github.com/tmrp/psn-mcp/commit/bb1fcd886a1019b8925769a17cfb3b6e895cfda8) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_recent_trophies to list the trophies a user earned in the last few days across all their games, newest first, in a single call. Each trophy carries its name, description, type, global rarity, and game, and the result counts what was earned overall, by type, and per game. PSN has no such list, so answering "what did I earn this week?" used to mean going through the trophy list game by game.

- [#108](https://github.com/tmrp/psn-mcp/pull/108) [`bb1fcd8`](https://github.com/tmrp/psn-mcp/commit/bb1fcd886a1019b8925769a17cfb3b6e895cfda8) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_wishlist to list the authenticated account's PlayStation Store wishlist with current prices, and optionally only the items on sale. Store prices now also carry serviceBranding when a price depends on a service, such as a PlayStation Plus members' discount.

### Patch Changes

- [#108](https://github.com/tmrp/psn-mcp/pull/108) [`bb1fcd8`](https://github.com/tmrp/psn-mcp/commit/bb1fcd886a1019b8925769a17cfb3b6e895cfda8) Thanks [@tmrp](https://github.com/tmrp)! - Fix psn_get_store_product reporting a subscription offer as the price. A game in the PlayStation Plus catalog was priced as "Included" and free; the price is now what buying it costs, and the subscription offer is reported separately as subscriptionOffer.

## 0.8.0

### Minor Changes

- [#106](https://github.com/tmrp/psn-mcp/pull/106) [`54daff9`](https://github.com/tmrp/psn-mcp/commit/54daff9a63878808244ba0f5ac67c57f9d969c48) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_find_game to look a game up by name in a user's play history and trophy list in a single call. Each match carries its title id and the id and service name of each of its trophy sets, along with play time and trophy progress, so a question about one game no longer starts with paging through a list for its id. Matching ignores case, accents, and punctuation; exact names are listed first, then the most recently played.

### Patch Changes

- [#106](https://github.com/tmrp/psn-mcp/pull/106) [`54daff9`](https://github.com/tmrp/psn-mcp/commit/54daff9a63878808244ba0f5ac67c57f9d969c48) Thanks [@tmrp](https://github.com/tmrp)! - Fix looking up the authenticated account's own profile. psn_get_profile failed with HTTP 400 for "me", because PSN's profile endpoint only takes a numeric account id; it now uses the account id carried in the access token, and "me" is the default user as in the other tools. The account's own online id also failed to resolve in every user-scoped tool, because PSN's player search leaves the searching account out of its results; an online id the search does not find is now checked against the authenticated account's own.

- [#106](https://github.com/tmrp/psn-mcp/pull/106) [`54daff9`](https://github.com/tmrp/psn-mcp/commit/54daff9a63878808244ba0f5ac67c57f9d969c48) Thanks [@tmrp](https://github.com/tmrp)! - Fix psn_get_store_deals and psn_search_store, which stopped returning results: the PlayStation Store no longer embeds a category's or a search's results in the page, and loads them in the browser instead. Both tools now read them from the store's GraphQL API, still without a PSN account, and report the store's own reason when a category id or page is not valid. Deals no longer include categoryName, which the page title supplied. psn_get_store_product is unchanged.

## 0.7.1

### Patch Changes

- [#102](https://github.com/tmrp/psn-mcp/pull/102) [`1b84a37`](https://github.com/tmrp/psn-mcp/commit/1b84a370f705c6ce95819a6524dac4d4983eceec) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#102](https://github.com/tmrp/psn-mcp/issues/102).

## 0.7.0

### Minor Changes

- [#100](https://github.com/tmrp/psn-mcp/pull/100) [`6027ae7`](https://github.com/tmrp/psn-mcp/commit/6027ae720e6dce82e273df5b50ca17e8bf0037f6) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_trophy_progress to report what a user has and hasn't earned in a game in a single call. Each trophy's name, description, type, and global rarity is merged with whether and when the user earned it, alongside earned and total counts overall and per trophy group. The game can be identified by its title id from played games, the purchased library, or presence, as well as by its trophy set id. Unearned trophies are listed by default, most commonly earned first.

## 0.6.0

### Minor Changes

- [#97](https://github.com/tmrp/psn-mcp/pull/97) [`7e55b0d`](https://github.com/tmrp/psn-mcp/commit/7e55b0d5231c1ec801d68e4954765790a30ec3ab) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_friends_presence to report which of a user's friends are online, on which platform, and what they are playing in a single call. Presence is fetched in bulk and profiles are resolved only for the friends returned. Set onlineOnly to false to include offline friends with their last-online dates.

### Patch Changes

- [#98](https://github.com/tmrp/psn-mcp/pull/98) [`dd5bfbf`](https://github.com/tmrp/psn-mcp/commit/dd5bfbf95a7f051b17ff47de83c18454eea03713) Thanks [@tmrp](https://github.com/tmrp)! - Report an expired or invalid NPSSO token with the sign-in guidance and PSN's own reason instead of "Authorization redirect did not contain a code parameter". The check for an authorization code matched the `error_code` parameter Sony adds when it rejects a token.

## 0.5.12

### Patch Changes

- [#95](https://github.com/tmrp/psn-mcp/pull/95) [`f0d1cb6`](https://github.com/tmrp/psn-mcp/commit/f0d1cb605f586c40bd19a15792926fca1ffbbcb0) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#95](https://github.com/tmrp/psn-mcp/issues/95).

## 0.5.11

### Patch Changes

- [#90](https://github.com/tmrp/psn-mcp/pull/90) [`ca064bd`](https://github.com/tmrp/psn-mcp/commit/ca064bd997300a3dbc9b056755c9ffb580a67720) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#90](https://github.com/tmrp/psn-mcp/issues/90).

- [#93](https://github.com/tmrp/psn-mcp/pull/93) [`f18cda9`](https://github.com/tmrp/psn-mcp/commit/f18cda9a40dd79c8609cedf3f215827df74d7ac8) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#93](https://github.com/tmrp/psn-mcp/issues/93).

## 0.5.10

### Patch Changes

- [#87](https://github.com/tmrp/psn-mcp/pull/87) [`6de2625`](https://github.com/tmrp/psn-mcp/commit/6de2625c090ae0149b7fba00dc7573d0f6c52c37) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#87](https://github.com/tmrp/psn-mcp/issues/87).

- [#89](https://github.com/tmrp/psn-mcp/pull/89) [`9615db8`](https://github.com/tmrp/psn-mcp/commit/9615db84d53b8d209ec9a891592e71a644edf8c3) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#89](https://github.com/tmrp/psn-mcp/issues/89).

## 0.5.9

### Patch Changes

- [#84](https://github.com/tmrp/psn-mcp/pull/84) [`a2d2ad0`](https://github.com/tmrp/psn-mcp/commit/a2d2ad0a5525cb9eba9d492e3baddcd20f852d67) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#84](https://github.com/tmrp/psn-mcp/issues/84).

- [#85](https://github.com/tmrp/psn-mcp/pull/85) [`21f877d`](https://github.com/tmrp/psn-mcp/commit/21f877df1ffc617cf82a6184ff30b1df30cb77e4) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#85](https://github.com/tmrp/psn-mcp/issues/85).

## 0.5.8

### Patch Changes

- [#75](https://github.com/tmrp/psn-mcp/pull/75) [`6ab721f`](https://github.com/tmrp/psn-mcp/commit/6ab721f570acafb7df7bef79a49031c494666460) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#75](https://github.com/tmrp/psn-mcp/issues/75).

- [#76](https://github.com/tmrp/psn-mcp/pull/76) [`4cd41d2`](https://github.com/tmrp/psn-mcp/commit/4cd41d20a3327c1eb3117f8e6a3c248da85b94b1) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update npm dependencies from Dependabot PR [#76](https://github.com/tmrp/psn-mcp/issues/76).

## 0.5.7

### Patch Changes

- [#71](https://github.com/tmrp/psn-mcp/pull/71) [`94a243e`](https://github.com/tmrp/psn-mcp/commit/94a243e1b859ecd6371c9cd13a5408e16cddca15) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump shell-quote from 1.10.0 to 1.12.0

## 0.5.6

### Patch Changes

- [#77](https://github.com/tmrp/psn-mcp/pull/77) [`151c1ef`](https://github.com/tmrp/psn-mcp/commit/151c1ef2a92bfdc5c2e9d1737ff19219aa85f465) Thanks [@tmrp](https://github.com/tmrp)! - Update node to lts

## 0.5.5

### Patch Changes

- [#73](https://github.com/tmrp/psn-mcp/pull/73) [`62022d5`](https://github.com/tmrp/psn-mcp/commit/62022d55a4f5273021751d88921232c28463dab1) Thanks [@tmrp](https://github.com/tmrp)! - Add security-gated Dependabot changesets, dependency update merging, and automated dependency-only releases.

## 0.5.4

### Patch Changes

- [`9f5e91a`](https://github.com/tmrp/psn-mcp/commit/9f5e91aa02431a3ea8414d86fe94b17a3ee0ed8c) Thanks [@tmrp](https://github.com/tmrp)! - Update dependencies

## 0.5.3

### Patch Changes

- [#59](https://github.com/tmrp/psn-mcp/pull/59) [`543d5a3`](https://github.com/tmrp/psn-mcp/commit/543d5a34514ef3bde1bb4d31c2988783992c9a5f) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update internal dependencies

## 0.5.2

### Patch Changes

- [#64](https://github.com/tmrp/psn-mcp/pull/64) [`c068e08`](https://github.com/tmrp/psn-mcp/commit/c068e08cdebfe3028b5f3e8b51221318d0f5e386) Thanks [@tmrp](https://github.com/tmrp)! - Fix purchased games returning an empty library for membership NONE by filtering unfiltered library pages locally. Apply pagination and play-time enrichment to matching entitlements, look ahead before returning nextOffset, and return exact totals only after reaching the end of the library. Clarify that NONE includes free entitlements and does not imply a paid purchase.

## 0.5.1

### Patch Changes

- [#62](https://github.com/tmrp/psn-mcp/pull/62) [`ffc58d7`](https://github.com/tmrp/psn-mcp/commit/ffc58d7ee80ec338f4f319144cf35c9b1dee06cd) Thanks [@tmrp](https://github.com/tmrp)! - Fix purchased-game requests rejected by Apollo CSRF protection by adding a preflight header, and include GraphQL error messages in HTTP failures. Fix browser login timeouts caused by command IDs outside Chrome's signed 32-bit range, read cookies through the browser debugging target, and retry temporary profile cleanup while the browser shuts down.

  Bound debugger HTTP requests and WebSocket handshakes, report protocol errors and disconnects promptly, and clean up listeners on every command outcome. Validate cookie responses and ignore malformed error fields without hiding useful diagnostics.

## 0.5.0

### Minor Changes

- [#60](https://github.com/tmrp/psn-mcp/pull/60) [`27472ee`](https://github.com/tmrp/psn-mcp/commit/27472eef91a39dadd44bcf6027cea7e1ed9426fc) Thanks [@tmrp](https://github.com/tmrp)! - Add psn_get_purchased_games to list the authenticated account's digital PS4/PS5 library with game and entitlement metadata, play time and play history enabled by default, pagination, and platform, membership, and license filters. Set includePlayTime to false to skip play-history lookups.

## 0.4.2

### Patch Changes

- [`5ebef26`](https://github.com/tmrp/psn-mcp/commit/5ebef26cf73f858b03ddf3b46379286559424f9c) Thanks [@tmrp](https://github.com/tmrp)! - Update internal dependencies and added npmrc rules

## 0.4.1

### Patch Changes

- [`7371ccd`](https://github.com/tmrp/psn-mcp/commit/7371ccde91e2c1c26f4bbce297f4a55e81318b01) Thanks [@tmrp](https://github.com/tmrp)! - Update internal dependencies

## 0.4.0

### Minor Changes

- [#48](https://github.com/tmrp/psn-mcp/pull/48) [`d2810ec`](https://github.com/tmrp/psn-mcp/commit/d2810ecc2d70fd8cc920c15e3a1f089a8881a65c) Thanks [@tmrp](https://github.com/tmrp)! - Support MCP 2026-07-28 over stdio while remaining compatible with legacy clients, and migrate to the TypeScript SDK v2.

## 0.3.3

### Patch Changes

- [`b292806`](https://github.com/tmrp/psn-mcp/commit/b29280629dda82fafc0f001f1b19f037c1d1a372) Thanks [@tmrp](https://github.com/tmrp)! - Update internal tooling by allow esbuild

## 0.3.2

### Patch Changes

- [#45](https://github.com/tmrp/psn-mcp/pull/45) [`4ba3b0b`](https://github.com/tmrp/psn-mcp/commit/4ba3b0b6e7d992d3b4da2c903a7d58f3268da04c) Thanks [@tmrp](https://github.com/tmrp)! - Remove the fixed-scope repair offer from the package documentation.

## 0.3.1

### Patch Changes

- [#44](https://github.com/tmrp/psn-mcp/pull/44) [`fff72f2`](https://github.com/tmrp/psn-mcp/commit/fff72f2b4d3bc8353d4bdd6a676eeaec77ecca81) Thanks [@tmrp](https://github.com/tmrp)! - Restore product prices, platforms, images, types, and concept ids by merging the PlayStation Store's normalized product-page caches.

- [`66cc733`](https://github.com/tmrp/psn-mcp/commit/66cc73379afe7fa7e5af97878eeea72ca84d741d) Thanks [@tmrp](https://github.com/tmrp)! - Update internal dependencies

## 0.3.0

### Minor Changes

- [#39](https://github.com/tmrp/psn-mcp/pull/39) [`729f12e`](https://github.com/tmrp/psn-mcp/commit/729f12e4d47814269a1097315e0ce371e47d8694) Thanks [@tmrp](https://github.com/tmrp)! - improve mcp robustness and project test coverage

## 0.2.2

### Patch Changes

- [`6e69219`](https://github.com/tmrp/psn-mcp/commit/6e69219f1e20a1ee2c303e13d29f03305adc1c95) Thanks [@tmrp](https://github.com/tmrp)! - update internal dependencies

## 0.2.1

### Patch Changes

- [#30](https://github.com/tmrp/psn-mcp/pull/30) [`0b25e17`](https://github.com/tmrp/psn-mcp/commit/0b25e1766f3a8efe77dbcae926e7f8104fd81e53) Thanks [@tmrp](https://github.com/tmrp)! - update readme

## 0.2.0

### Minor Changes

- [#27](https://github.com/tmrp/psn-mcp/pull/27) [`945355b`](https://github.com/tmrp/psn-mcp/commit/945355b5d184f3273df49c8de87039ed172e5558) Thanks [@tmrp](https://github.com/tmrp)! - added login flow help for mcp server

## 0.1.1

### Patch Changes

- [`b2579e9`](https://github.com/tmrp/psn-mcp/commit/b2579e973b0f7f0ff922a91a91a04d79747310b9) Thanks [@tmrp](https://github.com/tmrp)! - bump package version of node
