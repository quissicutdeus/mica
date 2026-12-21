---
name: expected-failure-lines-are-pinned
description:
  Adding an EXPECTED_FAILURE_LINES entry to scripts/test-endpoints.js also needs
  the count pin in server/__tests__/logGate.test.ts moved; test:endpoints alone
  stays green
metadata:
  type: feedback
---

# EXPECTED_FAILURE_LINES entries are pinned

An entry added to `EXPECTED_FAILURE_LINES` in `scripts/test-endpoints.js` is
counted by `server/__tests__/logGate.test.ts` ("every EXPECTED_FAILURE_LINES
entry carries a reason"). That test pins the number of literals and needs each
one's `//` reason comment on the line directly above it.

**Why:** MICA-148's hodlrJump flow allowlisted the Hodlr restore refusal and
passed `test:endpoints` (833 checks). The lead's batch verify then went red on
the stale pin (2026-12-21), because the lane never ran the unit test that reads
the harness file.

**How to apply:** after any edit to the harness's allowlists or catalogs, run
the unit tests that read that file as text: `logGate.test.ts` for
test-endpoints.js, and `integrationRunner.test.ts` for
`integration/scenarios/logGate.ts`. See also
[[break-every-predicate-the-refusal-rests-on]].

**An entry with a quote in it escapes the pin.** The test counts only lines
matching `/^\s*'/`, so a substring that contains `'` (Prettier writes it
double-quoted) is neither counted nor held to its reason comment. MICA-521's
first entry, `"failed for 'Marketplace listing"`, left the pin green at 2. Write
entries as quote-free substrings (`'[Payments] Credit to '`); widening the
test's filter is the server lane's file.
