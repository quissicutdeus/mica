---
name: transition-utility-overrides-duration
description:
  In sdk/app-utilities.css every `.transition*` class sets its own 150ms and
  easing and sits after `.duration-*`/`.ease-*`, so `duration-medium
  transition-all` actually runs at 150ms
metadata:
  type: project
---

# Transition utilities override duration and easing

`.duration-short`, `.duration-medium`, `.ease-standard` and `.ease-emphasized`
sit around line 570 of `sdk/app-utilities.css`. `.transition`,
`.transition-all`, `.transition-colors`, `.transition-opacity`,
`.transition-transform` and `.transition-transform-opacity` (MICA-456) sit
around line 2190, and each one sets `transition-duration: 150ms` and
`cubic-bezier(0.4, 0, 0.2, 1)`. All of them are single classes with equal
specificity, so the later rule wins:
`duration-medium ease-emphasized transition-all` runs for 150ms on the standard
curve, not on the medium token. This was checked on 2026-12-20.

**Why:** a class list looks as though it uses the motion tokens, but it doesn't.
Swapping one `.transition*` class for another therefore keeps the same timing,
so a MICA-456-style swap changes nothing about timing.

**How to apply:** do not claim a `duration-*` class changed a transition's
timing. If the tokens are meant to apply, that is a source-order fix for the
`sdk` lane, so report it as a finding. Related:
[[screenshots-spec-is-not-a-visual-assertion]].
