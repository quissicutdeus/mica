---
name: confirm-dialog-needs-animate-stub
description:
  An app test that opens the SDK ConfirmDialog fails in jsdom with
  "element.animate is not a function" unless the test stubs
  Element.prototype.animate
metadata:
  type: project
---

# A ConfirmDialog test needs an `Element.animate` stub

Opening `ConfirmDialog` (or anything else fading through `sdk/lib/motion`) in a
jsdom component test throws `TypeError: element.animate is not a function` the
moment the dialog mounts. Every test that clicks into the dialog fails; tests
that never open it pass, so the file looks half-broken.

Copy the stub from `sdk/ui/ConfirmDialog.test.ts` (originally
`RecentlyDeleted.test.ts`'s) to the top of the test file. It resolves `onfinish`
on a microtask, so the out-transition finishes and `queryByRole('dialog')` is
null after a confirm. MICA-521's `ListingDetail.test.ts` is a worked example.

**Why:** there is no shared setup stub; each file that needs it carries its own.
**How to apply:** any new app test that opens a dialog, sheet or other
`motion`-driven primitive.
