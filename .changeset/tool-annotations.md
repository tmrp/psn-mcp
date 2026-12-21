---
"psn-mcp": minor
---

Annotate every tool with MCP tool hints. The 20 tools that only read are marked read-only, so clients that ask before running a tool that might change something no longer need to ask for a trophy or store lookup. psn_begin_login, psn_complete_login, and psn_cancel_login are marked as not read-only and not destructive: they open or close the login browser and save the sign-in token, and change nothing on PSN.
