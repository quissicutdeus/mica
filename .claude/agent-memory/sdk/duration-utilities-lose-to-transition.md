---
name: duration-utilities-lose-to-transition
description: `.duration-*`/`.ease-*` sit above `.transition-*` in app-utilities.css, so the 150ms default wins; and blur on an opaque surface token is dead weight
metadata:
  type: project
---

# Duration and easing utilities lose to the transition utilities

In `sdk/app-utilities.css`, `.duration-short`/`.duration-medium`/`.ease-*`
(~:567) come before every `.transition*` rule (~:2190) at equal specificity, so
`transition-all duration-short ease-standard` actually runs 150ms on the default
curve. Found on MICA-456 (2026-12-20), left alone as out of scope.

**Why:** a "faster" duration class in markup is silently ignored; changing the
order changes every animated call site's timing at once, and CSS is out of
contract but add-ons still see it.

**How to apply:** when timing matters, don't trust the classes in markup — check
the cascade; fixing the order is its own ticket with an e2e pass.

Also from MICA-456: every surface role token is an opaque `rgb()` under every
seed (`sdk/lib/m3.ts` emits `rgba` only for scrim and glow), so a
`backdrop-blur-*` on a `bg-surface*` element paints nothing and only costs
frames. Dropping one is zero-visual. See [[gating-an-implicit-hook]] for the
other "looks load-bearing, isn't" traps.
