# Diagnostics go to a file, not the console

When instrumenting a stand-in (e.g. `warning-gate.js`) for a diagnostic run,
append to a file in the scratchpad, never `console.log`. `test-migrations.js`
wraps server calls in `captured()` and pins the exact console lines (e.g. "a
second apply changes nothing and says so"), so a debug line printed from inside
a stand-in lands in the captured lines and aborts the run mid-way on a check
that has nothing to do with what you were measuring (MICA-491, 2026-12-17).

**Why:** the first diagnostic run died at "mica.sql missing tables" on a KIXNOTE
line, and the whole-run inventory of warnings was lost.

**How to apply:**
`(await import('fs')).appendFileSync(<scratchpad>/<callsign>-diag.txt, …)`, and
make the gate record-without-throwing for the diagnostic run only, so one run
lists every warning instead of the first. Restore from a saved copy and `cmp`
afterwards.
