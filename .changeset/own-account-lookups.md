---
"psn-mcp": patch
---

Fix looking up the authenticated account's own profile. psn_get_profile failed with HTTP 400 for "me", because PSN's profile endpoint only takes a numeric account id; it now uses the account id carried in the access token, and "me" is the default user as in the other tools. The account's own online id also failed to resolve in every user-scoped tool, because PSN's player search leaves the searching account out of its results; an online id the search does not find is now checked against the authenticated account's own.
