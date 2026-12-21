# The endpoint harness runs every server timer on the wall clock

`scripts/lib/fivem-server-runtime.js` wraps `setInterval` around the real one,
so Battery's 5 s tick runs during `test:endpoints` exactly as on a server. It
writes `mica_battery` for every connected player, flow players included. Once a
minute a drain moves each held charge a whole percent. A tablet in use with no
charge held is loaded and written back at 100, a new row.

The access matrix diffs every table around each attack. A tick write that lands
between the two snapshots reads as the attack changing somebody else's row. The
matrix takes about 5 s, so this only shows on a slow run. MICA-474's longer flow
turned `messages:react.message_id` red on two inserts, A's and B's (rows
`#500000` and `#500001`), not a matrix player's.

What proved it was holding the cases 30 s after the parties connected
(`DIAG_DELAY_MS`), with every `mica_battery` change logged per case and the
table dumped with its write times. That reproduced both shapes of the failure.
The fix quiesces state, not the diff: `__resetBatteryState()` through the
harness bundle, then `settle()`, before the matrix resets its id ranges.

A new timer that writes rows will flake the matrix the same way. Look for one
first when a matrix failure names a table the action never touches.

**Second one, 2026-12-20 (MICA-490).** Hodlr's 30 s price snapshot
(`HodlrMarket.ts`, `mica_hodlr_price_history`) landed mid-case and failed
`notifications:clearNotifications.ids[0]` as "added a price row". It has no seam
that stops the tick, so the fix went one level down: the runtime stand-in's
`pauseIntervals()`/`resumeIntervals()` stop every interval the bundle started
for the whole matrix flow (`runShape` wraps it), and throw if none was found.
Timeouts keep running, since round timers and grace periods are what cases
drive. A future ticker is covered with no edit; a new flow that diffs whole
tables needs the same wrap.

**Third, a push not a row (2026-12-20).** `Signal.ts` polls every 2 s and emits
`mica:client:signal:set` to any source whose level changed, including every
source after a join or a restart, because the push cache starts empty. A check
that holds every push sent in a window catches one. It failed
`and the caller sees what nobody shows` in `unreachableTarget` once, with
`signal:set` to 2, 4 and 5. Fixed the same way as the matrix: `runShape` wraps
that flow in `quiet()`, which pauses every interval, settles, and resumes.
Paused, not filtered, so a `signal:set` the dial itself sent still fails.

Proving it needed the poll to fire inside the flow on purpose. A worktree-only
patch added a second 5 ms interval to `Signal.ts` that clears the cache and
polls, gated on a probe convar the flow switches on. Patching `POLL_MS` instead
made every flow noisy and failed an unrelated one first.

**`qbMail` too, closed the same day.** A source's first poll lands within 2 s of
its join, and `sendMessage` ends with 4 reconnecting as source 6, so that first
push could land in `qbMail`'s "2's phone is told, and nobody else's". The probe
aimed at `qbMail` failed exactly that check; wrapped in `quiet()` it passes. The
probe script takes the flow name, so the next flow that holds every push can be
proven the same way: red unwrapped, green wrapped.
