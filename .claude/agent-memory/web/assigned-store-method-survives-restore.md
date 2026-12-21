---
name: assigned-store-method-survives-restore
description:
  Several app store tests assign `feed.load = vi.fn()` or `feed.prepend =
  vi.fn()` directly; vi.restoreAllMocks never undoes an assignment, so a later
  describe in the same file silently gets the stub
metadata:
  type: project
---

# An assigned store method survives `restoreAllMocks`

`apps/glimpse/store.test.ts` sets `feed.prepend = vi.fn()` inside two tests, and
`apps/blabber/store.test.ts` sets `feed.load = vi.fn()` in a `beforeEach`. These
are assignments, not `vi.spyOn`, so `vi.restoreAllMocks()` leaves them in place
for every test that runs after them in the file. A describe added below one of
them passes on its own (`-t`) and fails in a full-file run: the store method it
calls is the stub, and the list never changes. I found this on 2026-12-20
(MICA-427).

**Why:** the symptom looks like the code under test never wrote. Instrumenting
the code shows that it did call the method, so the trap costs a long debugging
detour before you find the assignment.

**How to apply:** before adding a describe to an existing store test, grep the
file for `= vi.fn()` on a store member. Capture the real method in the describe
body (that runs at collection time, before any test) and put it back in
`beforeEach`. Do not rely on `restoreAllMocks`. If a case passes with `-t` and
fails in the full file, look here first.
