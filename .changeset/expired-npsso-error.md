---
"psn-mcp": patch
---

Report an expired or invalid NPSSO token with the sign-in guidance and PSN's own reason instead of "Authorization redirect did not contain a code parameter". The check for an authorization code matched the `error_code` parameter Sony adds when it rejects a token.
