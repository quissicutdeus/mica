---
name: marketplace-sale-is-the-sellers-word
description:
  Until MICA-521 a Marketplace "sale" was the seller's own markSold UPDATE (no
  buyer, no money, any price), so anything keyed on a sale is a trigger any
  player fires at will; and core Marketplace may not import an add-on (Hodlr),
  so it exposes a registry
metadata:
  type: project
---

# A Marketplace sale is the seller's word, and core cannot call the reaction

`markSold` in `server/services/Marketplace.ts` is a status UPDATE by the
listing's owner. No buyer, no payment, and the price is whatever the seller
typed at create. A feature that "reacts to a completed sale above X" therefore
gives every player a free trigger they time themselves. Found designing MICA-148
(2026-12-21): Hodlr jumps on a sale had to be bounded by the spread
(`J = min(jump_pct, spread_pct)`), share one global cooldown, and need the
listing to have been up for 30 minutes.

Marketplace is `core: true` and Hodlr is `core: false`. A core service importing
an add-on's file is the coreBoundary rule in spirit, even though
`sdk/coreBoundary.test.ts` scans only `server/lib`. So Marketplace exports
`onListingSold(listener)` and the add-on registers from its own file (as
[[dm-policy-registers-from-the-app]]). An add-on's export is published beside
its service, not in `server/lib/publicApi.ts`.

**How to apply:** treat any player-declared state change as attacker-timed
before hanging money on it. Prove the bound with a price × spread sweep that
asserts no round trip pays. Check both manifests' `core:` before one service
imports another.

**Superseded in part by MICA-521 (2026-12-21):** a sale is now a paid `buy`
(claim → `transfer` → reopen), `markSold` writes `removed`, and `onListingSold`
fires only after the money moves. A player's second character can still buy from
their first, so the "attacker-timed trigger" lesson still holds.
