---
name: shared-tree-breaks-hit-other-lanes
description:
  A red-proof break in a shared checkout ran under another lane's
  test:endpoints, and pkill -f scripts/test-endpoints.js killed that lane's run
  too; do the breaks in an isolated copy and stop only your own pid
metadata:
  type: feedback
---

# A break in the shared tree is a break in every lane's run

On 2026-12-20 (MICA-427) I ran red proofs as a teammate in the shared main
checkout. While one break of `server/lib/moderation.ts` was live, another lane
started `test:endpoints` two seconds before mine, so its run read the broken
file. When I stopped my batch, `pkill -f scripts/test-endpoints.js` killed that
lane's run as well as mine. It left both runs' MariaDB containers orphaned. Auto
mode then refused `docker rm -f` on the one that was not mine, correctly.
Meanwhile the server lane edited `DirectMessages.ts` mid-run, a file the batch
was about to break and "restore".

**Why:** several lanes share one tree and one Docker host. A temporary edit to
`server/` is visible to every gate anybody runs, and a name-pattern kill reaches
every lane's processes.

**How to apply:**

- Before breaking anything in a shared checkout, ask the lead for an isolated
  copy (a worktree with the uncommitted server files copied in), or for a window
  in which nobody runs a gate.
- Never kill by pattern. Stop your own background task by id; if a child
  outlives it, kill that pid alone, after checking its start time.
- Keep a batch of breaks under the tool timeout, or one per call. A batch killed
  mid-run leaves a server file broken.
- Abort a batch if a file changed since you copied it, and do not restore over
  someone's edit: the restore copy is stale.
