---
name: break-to-prove-on-a-copy-in-a-shared-tree
description:
  In the shared main checkout, a break-to-prove sed on the live file is seen by
  siblings' gates mid-run and reported as a red gate; break a copy instead
metadata:
  type: feedback
---

# Break-to-prove on a copy when lanes share one checkout

On 2026-12-21 (MICA-148) I proved a test fired by running `sed` on
`HodlrMarket.ts` to insert `if (false && …)`, ran vitest, and restored the file
from a backup, all in one shell command. A sibling lane ran `pnpm lint:ts`
inside that window. The lead got `no-constant-condition` as a red gate on my
work and had to send a round trip to clear it.

**Why:** a teammate lane in the shared main checkout has no isolation. Any
transient edit is part of the tree every sibling's gate reads.

**How to apply:** in a shared checkout, break a copy instead. Copy the module
into the scratchpad, point a throwaway test at it, or use `vi.doMock`. Or ask
for the break to run in a worktree. Never edit the live source to prove a test,
not even briefly. See [[break-to-prove-needs-the-file-in-fence]].
