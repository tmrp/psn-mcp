---
"psn-mcp": minor
---

Make psn_get_played_games and psn_get_trophy_titles return far less data. A page of 50 played games was around 390,000 characters, most of it store artwork that PSN sends twice and the game's name in every language. Each played game now has its ids, name, platform category, genres, one image, and play time, and its concept is reduced to conceptId. The trophy list no longer includes trophyTitleIconUrl and platinumTrophyIconUrl.
