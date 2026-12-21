---
name: fake-timers-before-the-client-import
description:
  A suite that imports '../client' must install fake timers in vi.hoisted, not
  beforeAll; import-time timers stay real otherwise and fire mid-case on a slow
  runner
metadata:
  type: feedback
---

# Fake timers go in before the client import

A suite that loads `client.ts` whole (`import '../client'`) installs fake timers
in `vi.hoisted(() => { vi.useFakeTimers(); })` and drains them with
`vi.runOnlyPendingTimers()` in `beforeAll`, asserting `vi.getTimerCount()` is 0.
It never installs them in `beforeAll` alone.

**Why:** imports run before `beforeAll`, so a timer a module starts at import
time (`Battery.ts`'s `battery:load`, one second in) is a real one.
`advanceTimersByTimeAsync` yields to the real event loop, so once that second
passes, the timer fires inside whichever case is recording. CI run 1866 failed
`hostileNuiPayloads` this way, and `focusRelease`'s `throwAt` shifted onto the
wrong native. Locally the sweep finishes inside the second, so it passed.
Calling `useFakeTimers()` again in `beforeAll` uninstalls the clock and silently
drops the pending fake timers.

**How to apply:** repro a wall-clock race with a real block that fake timers
cannot freeze:
`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)`. A
`performance.now()` or `Date.now()` busy-wait under fake timers spins forever,
because both are frozen.
