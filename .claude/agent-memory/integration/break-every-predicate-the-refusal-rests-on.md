---
name: break-every-predicate-the-refusal-rests-on
description:
  Breaking only the read's citizenid predicate in crashCashout left the access
  matrix green, because the settling UPDATE also carries citizenid; the victim's
  crash_at leaked unflagged until KEYED_SECRETS (2026-12-20)
metadata:
  type: project
---

# Break every predicate the refusal rests on, or the red proof proves nothing

MICA-490's red proof first dropped `citizenid` from `readOwnCrashRound` in
`server/services/Casino.ts` and nothing else. `test:endpoints` passed. The
conditional `UPDATE … WHERE id = ? AND citizenid = ?` still won nothing, the
re-read (also broken) found the row active, and the attack was answered
`{"ok":false,"reason":"busted","crash_at":…}`. That is a refusal to the matrix:
no row changed, and `crash_at` is not one of its leak markers.

Two things follow:

- **A break-proof has to remove the whole check.** Grep the handler for every
  statement that carries the predicate, and break all of them. With the read and
  the UPDATE both broken, the matrix went red: `NOT REFUSED … payout 100`.
- **The victim's crash point reached the attacker** under the read-only break,
  and nothing flagged it. Only the private marker, citizenid, license and the
  `private` text columns count as leaks (`secretsOf`). A column the server keeps
  hidden for gameplay, not privacy, was not covered. Closed the same day:
  `KEYED_SECRETS` in `access-matrix.js` matches the victim's crash point as the
  value of `crash_at`/`crash_point`, not by substring, since a short number sits
  inside ids. The victim's rounds are pinned at the 1000.00× cap and everyone
  else's below it, so the value is the victim's alone. The read-only break now
  fails on the reply and on a push.

**How to apply:** before calling a red proof done, list every statement in the
handler that names the citizen and say which ones you broke. When a reply under
a break carries a value from the victim's row, check whether `secretsOf` would
have seen it.
