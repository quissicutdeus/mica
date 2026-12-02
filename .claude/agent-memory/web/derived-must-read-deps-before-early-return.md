---
name: derived-must-read-deps-before-early-return
description:
  A $derived that early-returns on a non-reactive read (getBoundingClientRect,
  bind:this before mount) never subscribes to what it skipped; svelte 5.59
  stopped papering over it
metadata:
  type: project
---

# A $derived must read its reactive inputs before any early return

A `$derived.by` subscribes only to what it read on its last run. If it returns
early on a non-reactive check (`element.getBoundingClientRect().width === 0`, or
`element` still null) before reading the store it actually depends on, it never
re-runs on that store. Svelte 5.57 happened to re-run it via an upstream
derived's invalidation; 5.59.2 skips re-running a derived whose dependency
recomputed to an equal value, so the bug surfaced (`RemoveTarget.svelte`'s
`armed`, 2026-12-01, during the 5.57.3 → 5.59.2 bump).

**Why:** jsdom rects are 0-wide unless mocked, and in game a first-frame measure
can be too, so the highlight silently never arms.

**How to apply:** in any derived that mixes a non-reactive measure with reactive
input, read the reactive inputs first (`const { x, y } = drag;`) and say why in
a comment.
