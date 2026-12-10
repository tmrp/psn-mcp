---
"psn-mcp": minor
---

Add psn_get_trophy_progress to report what a user has and hasn't earned in a game in a single call. Each trophy's name, description, type, and global rarity is merged with whether and when the user earned it, alongside earned and total counts overall and per trophy group. The game can be identified by its title id from played games, the purchased library, or presence, as well as by its trophy set id. Unearned trophies are listed by default, most commonly earned first.
