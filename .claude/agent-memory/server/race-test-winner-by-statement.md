---
name: race-test-winner-by-statement
description:
  In a two-handler race test, which write reaches the stub first is not dispatch
  order when the two handlers await different things; pick the winner by the
  statement's text, and run the race both ways
metadata:
  type: feedback
---

# Pick a race test's winner by the statement, not by arrival

MICA-521's "a buy against the seller closing it" test let the first `update` to
arrive win, and dispatched the close first expecting it to win. The two paths
await different things before their UPDATE (the phone check, the guard read), so
the buy's claim arrived first and the test failed for a reason that had nothing
to do with the code.

The fix: the stub decides by SQL text (`sql.includes("SET \`status\` =
'sold'")`) which statement wins, holds every write on a gate until all have
arrived, and releases them in reverse order. Then loop over both winners. That
is MariaDB's real contract: exactly one UPDATE finds the row, whichever it is.

**Why:** a test whose outcome depends on microtask scheduling proves nothing
about the predicate, and it flakes when an unrelated await is added. **How to
apply:** "first to arrive wins" is fine only for two calls to the same action.
Across actions, name the winner. Related:
[[a-race-gate-catches-every-later-write]].
