---
"psn-mcp": patch
---

Fix psn_get_store_product reporting a subscription offer as the price. A game in the PlayStation Plus catalog was priced as "Included" and free; the price is now what buying it costs, and the subscription offer is reported separately as subscriptionOffer.
