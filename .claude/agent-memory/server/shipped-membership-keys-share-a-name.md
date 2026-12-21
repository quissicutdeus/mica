---
name: shipped-membership-keys-share-a-name
description:
  Every shipped members service uses one column name for membership.localKey and
  foreignKey, so code that swaps them passes every test built on real services
metadata:
  type: project
---

# Shipped membership keys share a name, so a swap is invisible

Messages (`conversation_id`) and Dark Chat messages (`channel_id`) declare
`membership.localKey` and `foreignKey` as the same column name. Code that reads
the row's group by `foreignKey`, or the members by `localKey`, therefore passes
every case driven through a real service. Crosshair caught it on MICA-427's
`moderationAudience` (2026-12-20); no suite had.

**How to apply:** when new code uses both keys, test it with a throwaway
`defineService` in the suite whose two keys differ (`thread_id` / `thread_ref`),
and a stub that answers each column differently, so a swap reaches the wrong
people. Prove it red by swapping the two in the code. See
[[negative-check-needs-a-positive-twin]].
