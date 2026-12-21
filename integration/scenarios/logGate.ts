// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { requireTap, type FailureLine } from '../lib/console';
import { runCommand } from '../lib/mica';
import type { Mode, Scenario, RunSignal } from '../runner';

/**
 * MICA-492: the in-server suite fails on a failure micaOS caught and logged, as `test:endpoints`
 * does since MICA-491. A scenario passes on what it asserts; a prune that errors beside it, a push
 * that throws in a timer, a start-up pass that gives up are logged and moved on from, and passed a
 * release run until this gate. It runs last in each mode and reads every failure line micaOS
 * printed on its own channel since the tap registered (`ConsoleTap.failures`, untruncated,
 * classified by `scripts/lib/log-gate.js`'s `FAILURE_LINE`).
 *
 * A line no entry below expects fails the run, and each one is printed in full on this resource's
 * channel as `log-gate: unexpected …`, so a first run on the box is also the record the list is
 * reconciled from. Lines printed before this resource started (micaOS's own boot) and after the
 * gate (nothing runs after it) are outside it.
 */

/**
 * A failure line a scenario provokes on purpose. `match` reads the line as `since` hands it, the
 * `Error: ` prefix stripped. Each entry names the scenarios that provoke it and why the line is
 * the right answer there, not a bug quieted: an entry is a statement about the run.
 */
export interface ExpectedFailure {
  match: RegExp;
  modes: readonly Mode[];
  scenarios: readonly string[];
  reason: string;
}

/**
 * Seeded from the code, not from a run (MICA-492): every line below is printed by the scenario it
 * names, at error level or worded as a failure, and that scenario waits for it. What the box's
 * runs print beyond these is learned from the gate's own `log-gate: unexpected` lines.
 * `integrationRunner.test.ts` holds each entry's scenarios to the registered suite and its modes.
 */
export const EXPECTED_FAILURES: readonly ExpectedFailure[] = [
  {
    match:
      /^\[micacrypt\] keygen refused: the key id '[^']*' is (not 1-16 of|already in the loaded)/,
    modes: ['standalone'],
    scenarios: ['crypto-micacrypt-keygen-prints-steps-and-writes-nothing'],
    reason:
      'keygen is handed paths and a loaded key id on purpose; refusing each at error level is ' +
      'the behaviour the scenario proves (ContentKeys.ts runKeygen)'
  },
  {
    match:
      /^\[micamedia\] upload to 127\.0\.0\.1 failed \(.*\); the photo was stored in the database instead\.$/,
    modes: ['standalone'],
    scenarios: ['http-media-upload-refused-keeps-the-photo-in-the-database'],
    reason:
      'the local image host answers 500, hangs up and redirects on purpose; the warning that the ' +
      'photo stayed in the database is what the scenario waits for (mediaHost.ts uploadImage)'
  },
  {
    match:
      /^\[micahttp\] webhook: posted the embed .* the host answered 500, so the post was refused\.$/,
    modes: ['standalone'],
    scenarios: ['http-micahttp-reports-a-500-without-throwing'],
    reason:
      'the local webhook answers 500 on purpose; micahttp reports it at error level, without ' +
      'throwing (OutboundHttp.ts report)'
  },
  {
    match: /^\[micahttp\] catalog: \S+\/addons\/(failing|moved)\.json \(custom\) is unavailable: /,
    modes: ['standalone'],
    scenarios: [
      'http-micahttp-reports-a-500-without-throwing',
      'http-micahttp-catalog-fetches-from-the-sink'
    ],
    reason:
      'the local catalog answers 500 (failing.json) or redirects (moved.json) on purpose; ' +
      'micahttp says it is unavailable at error level (OutboundHttp.ts reportCatalog)'
  },
  {
    // Seen on hoth's first gated run (run 1974): the same refused fetch as the entry above, said
    // a second time by the Store's own fetch (`warnFailure` in Store.ts), which warns on every
    // failed catalog fetch. Only the redirect is a failure line: failing.json's reason there is
    // 'the host answered 500', at warn level with no failure word, so it is never kept.
    match:
      /^\[micaOS\] add-on catalog https:\/\/127\.0\.0\.1:\d+\/addons\/moved\.json is unavailable: fetch failed: unexpected redirect$/,
    modes: ['standalone'],
    scenarios: ['http-micahttp-catalog-fetches-from-the-sink'],
    reason:
      'the local catalog redirects on purpose and the Store refuses to follow it; its fetch ' +
      'warns that the catalog is unavailable with the fetch failure (Store.ts warnFailure)'
  },
  {
    match: /^\[micahttp\] webhook: the post to \S+ failed: /,
    modes: ['standalone'],
    scenarios: ['http-micahttp-webhook-refuses-a-redirect'],
    reason:
      'the local webhook redirects on purpose, and micaOS refuses to follow it; the failed post ' +
      'is the refusal (OutboundHttp.ts report)'
  },
  {
    match: /^\[mica\] no phone to notify \S+ on; dropping the row\./,
    modes: ['esx'],
    scenarios: ['esx-character-recreated-in-its-slot-gets-a-new-phone'],
    reason:
      'a notification is sent on purpose for a character who was just deleted; dropping it at ' +
      'error level is what the scenario waits for (Notifications.ts)'
  }
];

export interface Judgement {
  /** Failure lines no entry for this mode expects: each one fails the gate. */
  unexpected: FailureLine[];
  /** How many lines each of this mode's entries excused, in the list's order. */
  excused: Array<{ entry: ExpectedFailure; count: number }>;
}

/** Which of `failures` this mode's entries excuse, and which they do not. Pure, for the test. */
export const judgeFailures = (
  failures: readonly FailureLine[],
  mode: Mode,
  expected: readonly ExpectedFailure[] = EXPECTED_FAILURES
): Judgement => {
  const own = expected.filter((entry) => entry.modes.includes(mode));
  const counts = own.map(() => 0);
  const unexpected: FailureLine[] = [];
  for (const line of failures) {
    const at = own.findIndex((entry) => entry.match.test(line.text));
    if (at === -1) unexpected.push(line);
    else counts[at] += 1;
  }
  return { unexpected, excused: own.map((entry, i) => ({ entry, count: counts[i] ?? 0 })) };
};

/**
 * The gate's positive control: a failure it provokes itself, in every mode, through micaOS. A
 * key id holding a slash is refused by `micacrypt keygen` with `console.error` and nothing
 * written. Its wording carries none of log-gate's failure words, so only the `Error: ` level
 * prefix makes it a failure line: seeing it in `failures` proves on this box, this run, that
 * micaOS's `console.error` arrives on `script:mica` with that prefix. Without it, a wrong channel
 * name or a runtime that prints no prefix would leave the gate passing everything.
 */
const PROBE_KID = 'log-gate/probe';
const PROBE = /^\[micacrypt\] keygen refused: the key id 'log-gate\/probe' is not 1-16 of/;

const say = (line: string): void => console.log(`log-gate: ${line}`);

const gate =
  (mode: Mode) =>
  async (signal: RunSignal): Promise<void> => {
    const tap = requireTap();
    const probeMark = tap.mark();
    await runCommand(`micacrypt keygen ${PROBE_KID}`);
    await tap.waitFor(probeMark, PROBE, 10_000, signal, "keygen's refusal of the gate's probe");
    const caught = tap.failures(probeMark).filter((line) => PROBE.test(line.text));
    if (caught.length === 0) {
      const channels = tap.channelsOf(probeMark, PROBE);
      throw new Error(
        `the probe's console.error arrived on ${channels.join(', ') || 'no channel'} but was ` +
          'not kept as a failure line from script:mica, so this gate would pass any run; the ' +
          "channel name or the runtime's Error: prefix is not what console.ts assumes"
      );
    }

    // Everything before the probe is the run's; after it, only what is not the probe.
    const failures = tap
      .failures()
      .filter((line) => line.seq < probeMark || !PROBE.test(line.text));
    const { unexpected, excused } = judgeFailures(failures, mode);

    say(
      `${failures.length} failure line(s) from script:mica in the ${mode} run, ` +
        `${failures.length - unexpected.length} expected, ${unexpected.length} unexpected`
    );
    for (const { entry, count } of excused) {
      say(`expected ${count}x (${entry.scenarios.join(', ')}): ${entry.match.source}`);
    }
    for (const line of unexpected) say(`unexpected [${line.channel}]: ${line.raw}`);

    if (unexpected.length > 0) {
      throw new Error(
        `${unexpected.length} failure line(s) micaOS logged that no scenario provokes on ` +
          `purpose, each printed in full above as 'log-gate: unexpected'; the first: ` +
          (unexpected[0]?.raw ?? '')
      );
    }
  };

/** One per mode, each last in its run (`scenarios/index.ts`). */
export const logGateScenarios: Scenario[] = [
  {
    id: 'log-gate-standalone-no-unexpected-failure-lines',
    mode: 'standalone',
    tickets: ['MICA-492'],
    timeoutMs: 20_000,
    run: gate('standalone')
  },
  {
    id: 'log-gate-qbx-no-unexpected-failure-lines',
    mode: 'qbx',
    tickets: ['MICA-492'],
    timeoutMs: 20_000,
    run: gate('qbx')
  },
  {
    id: 'log-gate-esx-no-unexpected-failure-lines',
    mode: 'esx',
    tickets: ['MICA-492'],
    timeoutMs: 20_000,
    run: gate('esx')
  }
];
