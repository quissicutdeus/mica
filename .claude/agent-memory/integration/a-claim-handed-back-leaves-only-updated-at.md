# A claim taken and handed back leaves only `updated_at`

A handler that claims a row (a conditional `UPDATE … SET status = 'sold'`), then
fails and reopens it, ends with every column as it was except `updated_at`.
`ON UPDATE CURRENT_TIMESTAMP` fires on the claim and stays put on the reopen. A
"nothing written" check that compares status and owner columns passes a refusal
that wrote twice. Comparing `updated_at` as-is also fails to catch it whenever
both writes land in the same second as the snapshot.

MICA-521's first buy answered `insufficient_funds` and `seller_offline` only
from `transfer`, after the claim. Meanwhile the listing read `sold` to every
other buyer. The harness caught it the moment `updated_at` was stamped
(`UPDATE … SET updated_at = '2026-01-01 00:00:00'`) before each refusal and the
whole row, stamp included, was held to its old value. Cody moved both refusals
ahead of the claim (`transferRefusal`), and removing that pre-check is the red
proof.

**How to apply:** before a refusal case on a table with `ON UPDATE`, stamp the
row's `updated_at` into the past through the admin connection, then compare the
whole row after. It is a measuring aid on the row the case is about, never an id
or a row planted for the handler. A claim/reopen path the server keeps on
purpose (a race past the pre-check, a stranded payment) is pinned as its own
case. See [[whole-db-diff-flakes-on-timestamps]] for the opposite trap, where
`updated_at` moving is allowed.
