---
name: signature-arm-sees-return-members
description:
  BASELINE_SIGNATURES prints a function's whole return type, so it already flags
  a dropped return member — but as "signature changed" needing judgment, not as
  a removal
metadata:
  type: project
---

# The signature arm already sees return members

Proving MICA-400 (2026-12-21): deleting `error` from `crudStore`'s return made
the **old** `publicSurface.test.ts` fail too — MICA-460's `BASELINE_SIGNATURES`
prints the inline return object, so `createCrudStore`'s signature text changed.
The ticket's "frozen nowhere" was stale once 460 landed.

**Why it still mattered:** the signature arm reports `signature changed` and
asks a human to classify widening vs narrowing, with an
accept-by-copying-the-`now`-line path. A lane can misread a lost member as
cosmetic and re-freeze it. `BASELINE_FACTORY_RETURNS` names it as
`factory return member removed`, which has no accept path.

**How to apply:** when a ticket says some shape is "frozen nowhere", run the
removal against the current suite first; if the signature arm catches it, report
that and say what the dedicated arm adds (a mechanical removal line), rather
than claiming it was uncaught. Related: [[add-on-hook-types-are-narrower]].
