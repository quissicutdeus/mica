---
name: worktree-snapshots-catch-lanes-mid-edit
description:
  Copying the shared tree's server/ into a scratch worktree snapshots other
  lanes mid-edit; a whole-file red break against HEAD fails early when siblings
  moved on
metadata:
  type: feedback
---

# A worktree snapshot can catch a lane mid-edit

A scratch worktree fed by copying the shared tree's uncommitted `server/` takes
whatever the other lanes hold at that second. On 2026-12-21 (MICA-443) a
test:schema run died at "MessageRepository.findByConversation pages by index" on
a sibling's half-written instants sweep; I reported it as a finding, and a
re-sync minutes later passed. Separately, a red proof that swapped in HEAD's
whole `Repository.ts` failed at number issuing, long before the check it was
meant to break, because the sibling's other files already depended on the new
one.

**Why:** a failure outside your flow, on a copied snapshot, is not evidence
against anyone until it reproduces on a fresh copy; and a red that fails
somewhere else proves nothing.

**How to apply:** before attributing a failure to another lane, re-sync and
re-run once, and isolate (HEAD plus only the files under test) to show your own
check passes. Break the one function the check guards (e.g. `selectList` to
plain `*`), not the whole file, and confirm the red lands on the named check.
See [[shared-tree-breaks-hit-other-lanes]],
[[break-every-predicate-the-refusal-rests-on]].
