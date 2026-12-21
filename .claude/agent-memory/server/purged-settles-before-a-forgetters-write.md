---
name: purged-settles-before-a-forgetters-write
description:
  An onCharacterDeleted forgetter that writes after `purged` races Devices,
  which lets the new phone through the moment `purged` settles
metadata:
  type: project
---

# A forgetter's write after `purged` races the released phone

`onCharacterDeleted(name, (citizenid, purged) => ...)` hands every forgetter the
same `purged` promise. `Devices.ts` stops holding a deleted citizen's phone
lookup the moment it settles. A forgetter that does its own write after `purged`
(MICA-443's `detachFromErasedPhone`) runs on a separate connection from the sync
that the released lookup starts. So a sync can read the rows before that write
commits. In 443 it found no legacy row and issued a fresh number. All the unit
tests passed, and Crosshair caught it in review.

**Why:** relying on registration order between forgetters, or on "after purged",
doesn't order anything against a reader in another module.

**How to apply:** make the follow-up write a promise of its own, stored at once
and keyed by citizen, that resolves and never rejects (`detaching` in
PhoneNumbers.ts). Have the reader that depends on the write await it. The test
to write: hold the write open after the purge settles, start the sync, and
assert that nothing is issued until the write is released. Related:
[[switch-forgetters-check-who-took-the-state]].
