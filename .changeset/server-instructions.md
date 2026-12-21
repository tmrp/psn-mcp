---
"psn-mcp": minor
---

Send server instructions when a client connects. They say what the server covers, that a question about one game starts with psn_find_game, that the store tools work without signing in, and how to sign in when a tool reports a missing or expired NPSSO token. Clients that load tool definitions on demand show a model only the tool names until it looks one up, so until now nothing told it when to reach for this server or where to start.
