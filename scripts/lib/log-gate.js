// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The lines that mean the server caught a failure and moved on (MICA-488, widened by MICA-491).
 *
 * `test:endpoints` runs the shipped server unmodified, and some of its failures are caught and
 * logged, not thrown: `[mica] the notification prune failed: …` and its kind sail through a
 * green run — the suite once returned 0 with the prune erroring on every start, that line in
 * its log. These helpers let a harness fail on such a line instead of printing past it.
 *
 * Two ways a line counts, either is enough:
 *
 * - **Its level.** Anything the server prints with `console.error` is a failure unless a run
 *   expects it. FXServer's Node runtime prints `console.error` as `Error: <text>` (seen on hoth,
 *   `integration/lib/console.ts`), and `test-endpoints.js`'s console tee tags it the same way
 *   with `errorLevelLine`. Two harnesses read this gate: `test-endpoints.js`, and the in-server
 *   suite, whose tap classifies each print with `FAILURE_LINE` before stripping that prefix and
 *   whose last scenario per mode fails on a line it does not expect (MICA-492,
 *   `integration/scenarios/logGate.ts`). This is the half that cannot miss a
 *   phrasing: MICA-491 counted 243 `console.error`/`console.warn` call sites under
 *   `server/` and found 99 whose wording no matcher of `failed` / `threw` / `could not` caught —
 *   `ServiceEndpoint`'s own `Error in <event>:` among them.
 * - **Its wording**, at any level: a tagged line (`[mica]`, `[micamedia]`, a retention policy's
 *   `[<label>]`, …) saying it `failed`, `threw`, `could not` or `could neither` do something, or
 *   `gave up`. This catches a failure logged at `console.log` or `console.warn`.
 *   `logGate.test.ts` reads every `console.error`/`console.warn` site in `server/` and holds each
 *   one to this gate or to a reviewed list there, so a new phrasing fails a unit test, not a
 *   run.
 *
 * Lives here rather than in `test-endpoints.js` for the reason `db-gates.js` lives outside
 * `verify.js`: the script runs its suite on import, so anything worth testing has to be
 * importable without being run.
 */

/** A `console.error` line as FXServer prints it, and as a harness's console tee must tag one. */
export const errorLevelLine = (text) => `Error: ${text}`;

/**
 * A line the server logged as a failure it caught and moved on from: printed at error level, or
 * a tagged line worded as a failure. Only the first line of a print is read, so a stack trace
 * cannot reach into it.
 */
export const FAILURE_LINE =
  /^Error: |^(?:Warning: )?\s*\[[^\]\n]+\][^\n]*?\b(?:failed|threw|could not|could neither|gave up)\b/i;

export const isFailureLine = (line) => FAILURE_LINE.test(line);

/**
 * The failure lines in `lines` that are not allowlisted. `expected` entries are substrings: a
 * failure line is expected only if it contains one, and an entry exists only with a reason at
 * its call site — an allowlist is a statement about the run, not a way to quiet a bug.
 */
export const unexpectedFailureLines = (lines, expected = []) =>
  lines.filter((line) => isFailureLine(line) && !expected.some((entry) => line.includes(entry)));
