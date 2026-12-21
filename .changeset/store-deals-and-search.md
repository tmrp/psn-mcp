---
"psn-mcp": patch
---

Fix psn_get_store_deals and psn_search_store, which stopped returning results: the PlayStation Store no longer embeds a category's or a search's results in the page, and loads them in the browser instead. Both tools now read them from the store's GraphQL API, still without a PSN account, and report the store's own reason when a category id or page is not valid. Deals no longer include categoryName, which the page title supplied. psn_get_store_product is unchanged.
