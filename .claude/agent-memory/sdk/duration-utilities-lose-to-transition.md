---
name: duration-utilities-lose-to-transition
description:
  Timing classes must sort after `.transition*` (MICA-509); JS fallback timers
  in web/src are coupled to those durations; blur on a surface token is dead
metadata:
  type: project
---

# Timing classes sort after the transition utilities

Until MICA-509 (2026-12-20), `.duration-*`/`.ease-*` sat above every
`.transition*` rule in `sdk/app-utilities.css` at equal specificity, so they
never applied: every pairing ran 150ms on the default curve. They now sort after
the transitions, pinned by `sdk/transitionOrder.test.ts`.

**Why:** fixing it made ~235 sites faster (100ms) and 17 slower (250ms). The
slow ones include the shade, drawer, control centre and swipe rows, whose JS "no
`transitionend` came" fallback timers in web/src are a hard-coded 250ms, written
as "slightly after the CSS duration".

**How to apply:** a CSS timing change is not just visual. Grep for `setTimeout`
beside `ontransitionend` in the components using the class, and name any timer
the lane has to move. A new utility that sets `transition-duration` must go
above the timing block.

Also from MICA-456: every surface role token is an opaque `rgb()` under every
seed (`sdk/lib/m3.ts` emits `rgba` only for scrim and glow), so a
`backdrop-blur-*` on a `bg-surface*` element paints nothing and only costs
frames. See [[gating-an-implicit-hook]] for the other "looks load-bearing,
isn't" traps.
