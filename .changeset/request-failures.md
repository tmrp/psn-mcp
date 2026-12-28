---
"psn-mcp": patch
---

Handle failed PSN requests better. A request that fails on a server error or a dropped connection is now tried up to twice more, so one hiccup no longer fails a tool that makes many requests, such as psn_get_closest_platinums. Account requests and the sign-in give up after 30 seconds without an answer, where they used to wait indefinitely. A tool call that has failed no longer keeps sending its remaining requests.
