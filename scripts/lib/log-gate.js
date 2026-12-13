// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The `[mica] … failed` lines that mean the server caught a failure and moved on (MICA-488).
 *
 * `test:endpoints` runs the shipped server unmodified, and some of its failures are caught and
 * logged, not thrown: `[mica] the notification prune failed: …` and its kind sail through a
 * green run — the suite once returned 0 with the prune erroring on every start, that line in
 * its log. These helpers let a harness fail on such a line instead of printing past it.
 *
 * The match is MICA-488's wording — a line the server logs as having `failed`. Other failure
 * phrasings exist in the server (`… threw:`, `… could not …`) and are deliberately not part of
 * this gate yet; widening it is a decision for a ticket that says so, not a silent expansion.
 *
 * Lives here rather than in `test-endpoints.js` for the reason `db-gates.js` lives outside
 * `verify.js`: the script runs its suite on import, so anything worth testing has to be
 * importable without being run.
 */

/** A line the server logged as a failure it caught and moved on from. */
export const FAILURE_LINE = /\[mica\][^\n]*\bfailed\b/i;

export const isFailureLine = (line) => FAILURE_LINE.test(line);

/**
 * The failure lines in `lines` that are not allowlisted. `expected` entries are substrings: a
 * failure line is expected only if it contains one, and an entry exists only with a reason at
 * its call site — an allowlist is a statement about the run, not a way to quiet a bug.
 */
export const unexpectedFailureLines = (lines, expected = []) =>
  lines.filter((line) => isFailureLine(line) && !expected.some((entry) => line.includes(entry)));
