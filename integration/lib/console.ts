// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { FAILURE_LINE } from '../../scripts/lib/log-gate.js';
import { sleep, type Signal } from './wait';

/**
 * What micaOS says on the console, read back (MICA-302).
 *
 * Its console commands answer only there — `micaschema` prints a report, `micacrypt` counts,
 * `micaimport` a table per line — so a scenario that drives one through `ExecuteCommand` reads
 * its answer the way an operator would. `RegisterConsoleListener` hands every console print to
 * this resource; each is kept as plain text, colour codes stripped, a line at a time.
 */
export interface ConsoleLine {
  seq: number;
  channel: string;
  text: string;
}

/**
 * FXServer's `^0`-`^9` colour codes and ANSI escapes, which sit between the words. Built from
 * the escape's code rather than written into the literal, which would be a control character
 * in a regex.
 */
const ESC = String.fromCharCode(27);
const COLOUR = new RegExp(`\\^\\d|${ESC}\\[[0-9;]*m`, 'g');

/**
 * FXServer's Node runtime prints `console.error` as `Error: <text>` and `console.warn` as
 * `Warning: <text>`. Seen on hoth (MICA-302's first real run): keygen's refusal arrived as
 * `Error: [micacrypt] keygen refused: …`, and a match anchored on `[micacrypt]` waited out its
 * whole timeout beside it. Stripped only before a `[tag]`, so text that merely says "Error:"
 * keeps it.
 */
const LEVEL_PREFIX = /^(?:Error|Warning): (?=\[)/;

/** One print's lines, colour codes stripped, the level prefix kept. Empty lines are dropped. */
const rawLines = (message: unknown): string[] =>
  String(message ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(COLOUR, '').trimEnd())
    .filter((line) => line.trim() !== '');

/** One print as the lines it holds, cleaned. Empty lines are dropped. */
export const consoleLines = (message: unknown): string[] =>
  rawLines(message).map((line) => line.replace(LEVEL_PREFIX, ''));

/**
 * The channel micaOS's own prints arrive on: FXServer names a resource's console
 * `script:<resource>`. The failure gate reads this one only, since qb's, ox's and FXServer's own
 * failures are not micaOS's to answer for (MICA-492). The gate's positive control proves on every
 * run that micaOS's `console.error` really arrives here; a wrong name fails it, never passes.
 */
export const MICA_CHANNEL = 'script:mica';

/**
 * A print micaOS made that `scripts/lib/log-gate.js` reads as a failure it caught and moved on
 * from: printed with `console.error`, or a tagged line worded as a failure.
 */
export interface FailureLine {
  /** The `seq` of the print's first line, so a mark taken before it is below it. */
  seq: number;
  channel: string;
  /** The print's first line as printed, `Error: ` or `Warning: ` prefix kept, never truncated. */
  raw: string;
  /** The same line as `since` hands it: the prefix stripped before a `[tag]`. */
  text: string;
}

/** The most lines kept: far more than a run prints, and a bound on a chatty server. */
const KEEP = 20_000;

/** micaOS's own tags: `[mica]`, `[micaOS]`, and each console command's. */
const MICA_TAG =
  /^\s*\[(mica|micaOS|micaschema|micacrypt|micaimport|micamedia|micahttp|micastorage)\]/;

export class ConsoleTap {
  private readonly lines: ConsoleLine[] = [];
  private readonly failed: FailureLine[] = [];
  private next = 0;

  /**
   * `ignore` is this resource's own channel: its protocol lines are not micaOS speaking.
   * `failureChannel` is the one whose failure lines `failures` keeps.
   */
  constructor(
    private readonly ignore: string,
    private readonly failureChannel: string = MICA_CHANNEL
  ) {}

  push(channel: unknown, message: unknown): void {
    const from = String(channel ?? '');
    if (from === this.ignore) return;
    const raw = rawLines(message);
    // Classified before the level prefix is stripped, since `Error: ` is half of what makes a
    // failure, and on the print's first line only, as log-gate reads it: a stack trace's lines
    // are the failure's detail, not more failures.
    const first = raw[0];
    if (from === this.failureChannel && first !== undefined && FAILURE_LINE.test(first)) {
      this.failed.push({
        seq: this.next,
        channel: from,
        raw: first,
        text: first.replace(LEVEL_PREFIX, '')
      });
    }
    for (const line of raw) {
      this.lines.push({ seq: this.next++, channel: from, text: line.replace(LEVEL_PREFIX, '') });
    }
    if (this.lines.length > KEEP) this.lines.splice(0, this.lines.length - KEEP);
  }

  /**
   * Every failure line micaOS printed since the tap registered, or since `mark`. Never trimmed:
   * the 20,000-line window above can drop the oldest line of a long run, and a failure early in
   * the run is the one a gate at its end must still see.
   */
  failures(mark = 0): FailureLine[] {
    return this.failed.filter((line) => line.seq >= mark);
  }

  /** The channel each line matching `match` since `mark` arrived on: the gate's diagnosis. */
  channelsOf(mark: number, match: RegExp): string[] {
    return [
      ...new Set(
        this.lines.filter((l) => l.seq >= mark && match.test(l.text)).map((l) => l.channel)
      )
    ];
  }

  /** A position to read from: every line pushed after this call has a `seq` at or above it. */
  mark(): number {
    return this.next;
  }

  since(mark: number): string[] {
    return this.lines.filter((line) => line.seq >= mark).map((line) => line.text);
  }

  /**
   * The first line at or after `mark` that matches, waiting for it up to `timeoutMs`. Throws
   * with what *was* said since the mark, which is the diagnosis when the expected line never
   * comes.
   */
  async waitFor(
    mark: number,
    match: RegExp,
    timeoutMs: number,
    signal: Signal,
    what: string
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.lines.find((line) => line.seq >= mark && match.test(line.text));
      if (found) return found.text;
      if (signal.aborted) throw new Error(`gave up waiting for ${what}`);
      if (Date.now() >= deadline) {
        // micaOS's tagged lines, and anything oxmysql or the Node runtime said about micaOS
        // (a transaction it could not complete, a filesystem write it refused).
        const said = this.lines
          .filter(
            (line) =>
              line.seq >= mark &&
              // `micaschema` too: a throw out of `micaschema apply` is said under that tag alone.
              (MICA_TAG.test(line.text) ||
                line.channel === 'script:oxmysql' ||
                (line.channel.includes('scripting') && line.text.includes('mica')))
          )
          .slice(-4)
          .map((line) => line.text)
          .join(' | ');
        throw new Error(
          `no ${what} within ${timeoutMs} ms` + (said ? `; said: ${said}` : '; nothing said')
        );
      }
      await sleep(100);
    }
  }
}

let tap: ConsoleTap | null = null;

/** The one tap, registered on first use. Null when this FXServer has no console listener. */
export const consoleTap = (): ConsoleTap | null => {
  if (tap) return tap;
  if (typeof RegisterConsoleListener !== 'function') return null;
  const created = new ConsoleTap(`script:${GetCurrentResourceName()}`);
  RegisterConsoleListener((channel: string, message: string) => created.push(channel, message));
  tap = created;
  return tap;
};

/** The tap, or a throw a scenario reports as its reason. */
export const requireTap = (): ConsoleTap => {
  const found = consoleTap();
  if (!found) throw new Error('this FXServer has no RegisterConsoleListener to read micaOS with');
  return found;
};
