# Larkspur Pantry

The Larkspur Pantry box desk app manages customer tickets for skips, pauses, cancellations, address changes, meal swaps, and complaints about missing or spoiled items. It integrates helpdesk, orders, subscription, payments, kitchen, and teamchat systems, ensuring proper approvals for office customers and high-value transactions, while maintaining kitchen schedules and filing weekly packing reports.

Built by **verified-delivery-harness**, version 1.0.0. Nobody wrote or reviewed this code by hand.

- `mold.json`: what the client's people said: every rule with its source, every default marked with its reason.
- `src/logic.ts`: this product's decisions, written by the builder model from the mold.
- `src/frame.ts`, `src/app.ts`: the harness's frame, the same for every product (exactly-once calls, approvals, webhooks, safe reading of customer text).

The examiner's checks are kept outside this repository, where the builder cannot read them. Gate for this version: 19/19 checks passed, 0 critical failed: PASSED
