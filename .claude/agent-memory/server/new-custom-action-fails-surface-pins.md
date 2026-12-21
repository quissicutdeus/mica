---
name: new-custom-action-fails-surface-pins
description:
  A new registerEvent action fails three pins only the full server run shows —
  hostilePayloads' surface counts and stolen-id category, clientAuthoritative's
  counts — and reachability fails while its contract has no handler
metadata:
  type: project
---

# A new custom action fails three pins the targeted run never loads

MICA-521 added `marketplace:buy`. `Marketplace.test.ts` was green, and the full
`pnpm test:unit:server` run still failed three more tests:

- `hostilePayloads.test.ts` "found the whole registered surface, exactly": the
  `endpoint` and `custom` counts each go up by one.
- `hostilePayloads.test.ts` "another citizen's 'id' is checked as the caller's":
  an action whose whole point is to write **another** player's row (a buy, a
  report) is neither asked-about nor refused. Pin it in `STOLEN_ID_IS_TARGET`
  with the reason. Do not loosen the handler.
- `clientAuthoritative.test.ts` "found the whole client-reachable surface":
  `endpoint actions` and `every server entry` each go up by one.

While the contract is committed and the handler is not, `reachability.test.ts`
"declares nothing the server does not answer" is red. That is expected between
phase 1 and phase 2.

**How to apply:** after adding any action, run the whole server project before
reporting. Bump the counts by exactly the number of actions added. A stolen-id
failure is a real category question, not a count. Related:
[[disabling-generic-crud-fans-out]], [[new-column-trips-the-privacy-pin]].
