---
"psn-mcp": minor
---

Add psn_find_game to look a game up by name in a user's play history and trophy list in a single call. Each match carries its title id and the id and service name of each of its trophy sets, along with play time and trophy progress, so a question about one game no longer starts with paging through a list for its id. Matching ignores case, accents, and punctuation; exact names are listed first, then the most recently played.
