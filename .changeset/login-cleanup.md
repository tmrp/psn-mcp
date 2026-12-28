---
"psn-mcp": patch
---

Close the login browser and delete its temporary profile when the server stops in the middle of a login. Quitting the MCP client after psn_begin_login used to leave the browser open, possibly signed in to PlayStation, and its profile on disk.
