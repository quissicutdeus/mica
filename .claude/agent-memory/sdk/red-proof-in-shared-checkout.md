---
name: red-proof-in-shared-checkout
description:
  Breaking a source file in the shared main checkout to prove a test red leaks
  into teammates' suite runs — use a scratch worktree
metadata:
  type: feedback
---

# Red proofs belong in a worktree

Proving a check red by editing the source in the **shared main checkout** (even
for a few seconds, restored straight after) makes any teammate's concurrent
`test:unit:web` fail on your test, and they report it as your bug. 2026-12-21,
MICA-445: Hunter's full run landed inside the window where `formatNumber`'s
clamp was switched off.

**Why:** lanes share the main checkout; a suite run reads whatever is on disk at
that moment.

**How to apply:** the lead's rule (2026-12-21, after the third collision that
day): red proofs go in your own worktree, never the shared checkout —
`git worktree add .claude/worktrees/fox-proof HEAD`, copy your files in,
`pnpm install --frozen-lockfile --offline`, prove, then remove it. No exceptions
for "only a few seconds".
