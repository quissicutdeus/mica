---
name: harness-createobject-answers-zero
description:
  nuiHarness answers CreateObject with 0, so DeviceAnimation never holds a prop
  and removeProp never calls DeleteObject unless a suite overrides it
metadata:
  type: feedback
---

# The harness's prop is no prop

`client/__tests__/nuiHarness.ts` answers every native with the zero of its
return type, so `CreateObject` answers `0`. `DeviceAnimation.prop` is then `0`,
which `removeProp` reads as "nothing in hand": a close never calls
`DeleteObject`, and an assertion that the prop was dropped passes vacuously or
fails for the wrong reason.

**Why:** found writing `serverEndedCall.test.ts` (MICA-477); asserting
`DeleteObject` after a confiscation saw nothing until `CreateObject` answered a
non-zero handle.

**How to apply:** a suite that asserts the prop is deleted wraps `CreateObject`
to answer a handle (that suite uses `4242`) and asserts `DeleteObject` got that
handle. Let the spawn's promise settle first (`vi.runOnlyPendingTimersAsync()`).
