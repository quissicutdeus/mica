// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import {
  MODES,
  doneLine,
  failLine,
  oneLine,
  passLine,
  runScenarios,
  skipLine,
  type Mode,
  type RunSignal,
  type Scenario
} from '../../integration/runner';
import { scenarios as registered } from '../../integration/scenarios';
import { scenarioIds } from '../../scripts/pack-integration.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { consoleLines, ConsoleTap, type FailureLine } from '../../integration/lib/console';
import {
  EXPECTED_FAILURES,
  judgeFailures,
  logGateScenarios
} from '../../integration/scenarios/logGate';

/**
 * MICA-302: the integration runner, held to the protocol the release harness reads. The harness
 * fails a run on any FAIL line and on a missing done line, so the properties pinned here are the
 * exact line shapes, the order, and that one scenario's throw, rejection or hang never costs the
 * others their turn or the run its done line.
 */

const scenario = (
  id: string,
  run: Scenario['run'],
  timeoutMs?: number,
  mode: Mode = 'standalone'
): Scenario => ({
  id,
  mode,
  tickets: ['MICA-302'],
  run,
  ...(timeoutMs === undefined ? {} : { timeoutMs })
});

/**
 * How long a scenario that ran took, as its line ends with it. `lines` compares without it, since
 * a real clock makes it differ run to run; `raw` keeps it, for the cases below that pin it on an
 * injected clock.
 */
const ELAPSED = / \(\d+ ms\)$/;

const run = async (
  scenarios: Scenario[],
  over: { budgetMs?: number; defaultTimeoutMs?: number; mode?: Mode; now?: () => number } = {}
) => {
  const raw: string[] = [];
  const result = await runScenarios(scenarios, {
    print: (line) => raw.push(line),
    mode: over.mode ?? 'standalone',
    defaultTimeoutMs: over.defaultTimeoutMs ?? 1_000,
    budgetMs: over.budgetMs ?? 10_000,
    ...(over.now === undefined ? {} : { now: over.now })
  });
  return { lines: raw.map((line) => line.replace(ELAPSED, '')), raw, result };
};

const never = (): Promise<void> => new Promise<void>(() => {});

describe('the protocol lines', () => {
  it('are exactly the shapes the harness greps for', () => {
    expect(passLine('schema-ok')).toBe('integration: PASS schema-ok');
    expect(failLine('schema-ok', 'missing tables: a, b')).toBe(
      'integration: FAIL schema-ok: missing tables: a, b'
    );
    expect(doneLine(3, 1)).toBe('integration: done 3 passed 1 failed');
    expect(doneLine(0, 0)).toBe('integration: done 0 passed 0 failed');
    expect(skipLine('qbx-thing', 'standalone', 'qbx')).toBe(
      'integration: SKIP qbx-thing: needs a qbx run, and this is the standalone run'
    );
  });

  it('keeps a reason on one line, says something when it is empty, and caps it', () => {
    expect(failLine('x', 'first\nsecond\r\n\tthird')).toBe(
      'integration: FAIL x: first second third'
    );
    expect(failLine('x', '   ')).toBe('integration: FAIL x: no reason given');
    const long = oneLine('y'.repeat(5_000));
    expect(long.length).toBe(400);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('how long each scenario took', () => {
  it('is a suffix on a run line only, rounded, and never negative', () => {
    expect(passLine('schema-ok', 1234.4)).toBe('integration: PASS schema-ok (1234 ms)');
    expect(failLine('schema-ok', 'missing tables: a, b', 7)).toBe(
      'integration: FAIL schema-ok: missing tables: a, b (7 ms)'
    );
    expect(passLine('clock-stepped-back', -3)).toBe('integration: PASS clock-stepped-back (0 ms)');
    // The startup failure and every refusal before a run take no time, and say none.
    expect(passLine('schema-ok')).toBe('integration: PASS schema-ok');
    expect(failLine('startup', 'mica is stopped')).toBe(
      'integration: FAIL startup: mica is stopped'
    );
  });

  it("ends each run scenario's PASS or FAIL line with its milliseconds on the clock", async () => {
    let t = 1_000;
    const { raw } = await run(
      [
        scenario('quick', async () => {
          t += 250;
        }),
        scenario('slow-then-fails', async () => {
          t += 4_321;
          throw new Error('the row is not there');
        })
      ],
      { now: () => t }
    );
    expect(raw).toEqual([
      'integration: PASS quick (250 ms)',
      'integration: FAIL slow-then-fails: the row is not there (4321 ms)',
      'integration: done 1 passed 1 failed'
    ]);
  });

  it('puts none on a SKIP, a refusal, a scenario the budget never reached, or the done line', async () => {
    let t = 0;
    const { raw } = await run(
      [
        scenario('own', async () => {
          t += 5;
        }),
        scenario('theirs', async () => {}, undefined, 'qbx'),
        scenario('own', async () => {}),
        scenario('eats', async () => {
          t += 200;
        }),
        scenario('never', async () => {})
      ],
      { now: () => t, budgetMs: 100 }
    );
    expect(raw).toEqual([
      'integration: PASS own (5 ms)',
      'integration: SKIP theirs: needs a qbx run, and this is the standalone run',
      'integration: FAIL own: a second scenario has this id; not run',
      'integration: PASS eats (200 ms)',
      "integration: FAIL never: not run: the suite's 100 ms budget is spent",
      'integration: done 2 passed 2 failed'
    ]);
  });

  /**
   * The box's wrapper reads these lines, and it is pinned by sha on hoth, so it is read here
   * rather than changed: the PASS id is the first word after `PASS`, PASS and FAIL lines are
   * counted by how they start, and the done line by a regex with nothing after `failed`.
   */
  it("leaves the wrapper's ids and counts as they were", () => {
    const wrapper = readFileSync(
      join(__dirname, '..', '..', 'scripts', 'deploy', 'mica-smoke-release.sh'),
      'utf8'
    );
    expect(wrapper).toContain("sed -E 's/^integration: PASS ([^ ]+).*/\\1/'");
    expect(wrapper).toContain("grep -c '^integration: PASS '");
    expect(wrapper).toContain("grep -c '^integration: FAIL '");
    expect(wrapper).toContain("local done_re='integration: done ([0-9]+) passed ([0-9]+) failed'");

    const id = 'casino-crash-busts-on-the-server-timer-and-pushes';
    expect(passLine(id, 9_984).replace(/^integration: PASS ([^ ]+).*/, '$1')).toBe(id);
    expect(passLine(id, 9_984).startsWith('integration: PASS ')).toBe(true);
    expect(failLine(id, 'timed out after 1664 ms', 1_664).startsWith('integration: FAIL ')).toBe(
      true
    );
  });
});

/**
 * The run's three numbers against the wrapper's window. The wrapper's `INTEGRATION_TIMEOUT`
 * starts once it has read `mica started!`, and the suite must print its done line inside it:
 * ready, the settle and the budget, with 15 s left for the wrapper's poll and the line itself.
 * Read from both files, so neither can move without this noticing.
 */
describe("the suite's time against the wrapper's", () => {
  const root = join(__dirname, '..', '..');
  const server = readFileSync(join(root, 'integration', 'server.ts'), 'utf8');
  const wrapper = readFileSync(join(root, 'scripts', 'deploy', 'mica-smoke-release.sh'), 'utf8');
  const constant = (name: string): number => {
    const match = new RegExp(`^const ${name} = ([0-9_]+);$`, 'm').exec(server);
    expect(match, `integration/server.ts declares ${name}`).not.toBeNull();
    return Number(match![1].replace(/_/g, ''));
  };

  it('ready, settle and budget leave 15 s of the default INTEGRATION_TIMEOUT', () => {
    const window = /^INTEGRATION_TIMEOUT=(\d+)$/m.exec(wrapper);
    expect(window, 'the wrapper declares INTEGRATION_TIMEOUT').not.toBeNull();
    const total =
      constant('READY_TIMEOUT_MS') + constant('STARTUP_SETTLE_MS') + constant('BUDGET_MS');
    expect(total + 15_000).toBeLessThanOrEqual(Number(window![1]) * 1_000);
  });

  it('are the numbers the run uses', () => {
    expect(server).toContain('Date.now() + READY_TIMEOUT_MS');
    expect(server).toContain('await sleep(STARTUP_SETTLE_MS);');
    expect(server).toContain('budgetMs: BUDGET_MS');
  });
});

describe('runScenarios', () => {
  it('runs in the order given, one at a time, and ends with the done line', async () => {
    const order: string[] = [];
    let active = 0;
    const step = (id: string, ms: number) =>
      scenario(id, async () => {
        active += 1;
        expect(active).toBe(1);
        order.push(`start ${id}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(`end ${id}`);
        active -= 1;
      });
    const { lines, result } = await run([step('a', 30), step('b', 1), step('c', 10)]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    expect(lines).toEqual([
      'integration: PASS a',
      'integration: PASS b',
      'integration: PASS c',
      'integration: done 3 passed 0 failed'
    ]);
    expect(result).toEqual({ passed: 3, failed: 0, skipped: 0 });
  });

  it('isolates a throw, a rejection and a non-Error rejection, and runs the rest', async () => {
    const { lines, result } = await run([
      scenario('sync-throw', () => {
        throw new Error('boom');
      }),
      scenario('rejects', async () => {
        throw new Error('the row is not there');
      }),
      scenario('rejects-a-string', () => Promise.reject('plain string')),
      scenario('still-runs', async () => {})
    ]);
    expect(lines).toEqual([
      'integration: FAIL sync-throw: boom',
      'integration: FAIL rejects: the row is not there',
      'integration: FAIL rejects-a-string: plain string',
      'integration: PASS still-runs',
      'integration: done 1 passed 3 failed'
    ]);
    expect(result).toEqual({ passed: 1, failed: 3, skipped: 0 });
  });

  it('fails a hung scenario at its own timeout, signals it, and moves on', async () => {
    let seen: RunSignal | null = null;
    // The default timeout is made enormous so that a runner which ignored the scenario's own 50 ms
    // would hang until vitest's test timeout fails the case, instead of racing a wall-clock bound
    // that a loaded machine can overrun.
    const { lines } = await run(
      [
        scenario(
          'hangs',
          (signal) => {
            seen = signal;
            return never();
          },
          50
        ),
        scenario('after', async () => {})
      ],
      { defaultTimeoutMs: 600_000 }
    );
    expect(lines).toEqual([
      'integration: FAIL hangs: timed out after 50 ms',
      'integration: PASS after',
      'integration: done 1 passed 1 failed'
    ]);
    expect((seen as RunSignal | null)?.aborted).toBe(true);
  });

  it('uses the default timeout for a scenario that names none', async () => {
    const { lines } = await run([scenario('slow', never)], { defaultTimeoutMs: 40 });
    expect(lines[0]).toBe('integration: FAIL slow: timed out after 40 ms');
  });

  it('does not report a rejection that lands after the timeout as unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { lines } = await run([
        scenario(
          'late-reject',
          () =>
            new Promise<void>((_resolve, reject) =>
              setTimeout(() => reject(new Error('late')), 60)
            ),
          20
        )
      ]);
      expect(lines[0]).toBe('integration: FAIL late-reject: timed out after 20 ms');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('caps every scenario at the budget left, and fails the ones the budget never reaches', async () => {
    const ran: string[] = [];
    const { lines, result } = await run(
      [
        scenario('eats-the-budget', never, 10_000),
        scenario('never-reached', async () => {
          ran.push('never-reached');
        })
      ],
      { budgetMs: 60 }
    );
    expect(ran).toEqual([]);
    // The cap is the budget left when the scenario started, which is the whole 60 ms less however
    // long the runner took to get there: that is not 50 or more on a loaded machine.
    const capped = /^integration: FAIL eats-the-budget: timed out after (\d+) ms$/.exec(lines[0]!);
    expect(capped).not.toBeNull();
    expect(Number(capped![1])).toBeGreaterThan(0);
    expect(Number(capped![1])).toBeLessThanOrEqual(60);
    expect(lines[1]).toBe(
      "integration: FAIL never-reached: not run: the suite's 60 ms budget is spent"
    );
    expect(lines[2]).toBe('integration: done 0 passed 2 failed');
    expect(result).toEqual({ passed: 0, failed: 2, skipped: 0 });
  });

  it('counts a scenario cut off at the budget as spending it, whatever the clock still reads', async () => {
    // A timer can fire a millisecond before Date.now() agrees; a clock that never moves is that
    // case in its limit, and the next scenario must still not run.
    const ran: string[] = [];
    const { lines, result } = await run(
      [
        scenario('eats-the-budget', never, 10_000),
        scenario('never-reached', async () => {
          ran.push('never-reached');
        })
      ],
      { budgetMs: 30, now: () => 0 }
    );
    expect(ran).toEqual([]);
    expect(lines).toEqual([
      'integration: FAIL eats-the-budget: timed out after 30 ms',
      "integration: FAIL never-reached: not run: the suite's 30 ms budget is spent",
      'integration: done 0 passed 2 failed'
    ]);
    expect(result).toEqual({ passed: 0, failed: 2, skipped: 0 });
  });

  it('refuses a malformed or repeated id without running it', async () => {
    const ran: string[] = [];
    const ok = (id: string) =>
      scenario(id, async () => {
        ran.push(id);
      });
    const { lines } = await run([ok('fine'), ok('fine'), ok('Has Spaces')]);
    expect(ran).toEqual(['fine']);
    expect(lines).toEqual([
      'integration: PASS fine',
      'integration: FAIL fine: a second scenario has this id; not run',
      'integration: FAIL Has_Spaces: not a lower-kebab-case id',
      'integration: done 1 passed 2 failed'
    ]);
  });

  it('prints only the done line for an empty suite', async () => {
    const { lines } = await run([]);
    expect(lines).toEqual(['integration: done 0 passed 0 failed']);
  });
});

/**
 * MICA-304. A scenario belongs to one of the box's two runs, and in the other it is not absent: it
 * prints a SKIP line, which the wrapper holds to the list the zip was packed with. A silent skip
 * is the failure this exists to rule out.
 */
describe('the runs', () => {
  it('skips, with a printed line and without running, a scenario of the other run', async () => {
    const ran: string[] = [];
    const mark = (id: string) => async () => {
      ran.push(id);
    };
    const mixed = [
      scenario('own', mark('own')),
      scenario('theirs', mark('theirs'), undefined, 'qbx'),
      scenario('esx-only', mark('esx-only'), undefined, 'esx'),
      scenario('own-too', mark('own-too'))
    ];

    const standalone = await run(mixed, { mode: 'standalone' });
    expect(standalone.lines).toEqual([
      'integration: PASS own',
      'integration: SKIP theirs: needs a qbx run, and this is the standalone run',
      'integration: SKIP esx-only: needs a esx run, and this is the standalone run',
      'integration: PASS own-too',
      'integration: done 2 passed 0 failed'
    ]);
    expect(standalone.result).toEqual({ passed: 2, failed: 0, skipped: 2 });
    expect(ran).toEqual(['own', 'own-too']);

    ran.length = 0;
    const qbx = await run(mixed, { mode: 'qbx' });
    expect(qbx.lines).toEqual([
      'integration: SKIP own: needs a standalone run, and this is the qbx run',
      'integration: PASS theirs',
      'integration: SKIP esx-only: needs a esx run, and this is the qbx run',
      'integration: SKIP own-too: needs a standalone run, and this is the qbx run',
      'integration: done 1 passed 0 failed'
    ]);
    expect(qbx.result).toEqual({ passed: 1, failed: 0, skipped: 3 });
    expect(ran).toEqual(['theirs']);

    ran.length = 0;
    const esx = await run(mixed, { mode: 'esx' });
    expect(esx.lines).toEqual([
      'integration: SKIP own: needs a standalone run, and this is the esx run',
      'integration: SKIP theirs: needs a qbx run, and this is the esx run',
      'integration: PASS esx-only',
      'integration: SKIP own-too: needs a standalone run, and this is the esx run',
      'integration: done 1 passed 0 failed'
    ]);
    expect(esx.result).toEqual({ passed: 1, failed: 0, skipped: 3 });
    expect(ran).toEqual(['esx-only']);
  });

  it('fails, rather than skips, a scenario whose mode is not one of the three', async () => {
    const odd = { ...scenario('odd', async () => {}), mode: 'arm' } as unknown as Scenario;
    const { lines, result } = await run([odd]);
    expect(lines).toEqual([
      "integration: FAIL odd: has mode 'arm', which is not a mode",
      'integration: done 0 passed 1 failed'
    ]);
    expect(result).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  it('does not let a skipped scenario spend the budget or shadow a later one with its id', async () => {
    const { lines } = await run(
      [
        scenario('theirs', never, undefined, 'qbx'),
        scenario('theirs', async () => {}, undefined, 'qbx'),
        scenario('own', async () => {})
      ],
      { budgetMs: 50 }
    );
    // A second scenario with a skipped one's id is still the duplicate it is.
    expect(lines).toEqual([
      'integration: SKIP theirs: needs a qbx run, and this is the standalone run',
      'integration: FAIL theirs: a second scenario has this id; not run',
      'integration: PASS own',
      'integration: done 1 passed 1 failed'
    ]);
  });
});

/**
 * MICA-304. The suite as it is registered, held to the numbers the wrapper's lists are packed
 * from. The three counts below are the runs' skips: a scenario added to any mode changes one,
 * which is the point of writing them down, since a count nobody had to update is a scenario
 * nobody had to decide the mode of.
 */
describe('the registered suite', () => {
  // MICA-492 added one log gate to each.
  const STANDALONE = 69;
  const QBX = 7;
  const ESX = 7;

  const printed = async (mode: Mode) => {
    const lines: string[] = [];
    // Nothing runs: the other run's scenarios are the only ones this asks about, so the run
    // function is replaced by one that records its id and the skips are read off the output.
    const probe = registered.map((entry) => ({
      ...entry,
      run: async () => {
        lines.push(`ran ${entry.id}`);
      }
    }));
    const result = await runScenarios(probe, {
      print: (line) => lines.push(line),
      mode,
      defaultTimeoutMs: 1_000,
      budgetMs: 60_000
    });
    return { lines, result };
  };

  it('has a mode on every scenario, from the three there are', () => {
    expect(registered.length).toBe(STANDALONE + QBX + ESX);
    for (const entry of registered) expect(MODES).toContain(entry.mode);
    expect(registered.filter((e) => e.mode === 'standalone')).toHaveLength(STANDALONE);
    expect(registered.filter((e) => e.mode === 'qbx')).toHaveLength(QBX);
    expect(registered.filter((e) => e.mode === 'esx')).toHaveLength(ESX);
  });

  it.each([
    ['qbx', QBX],
    ['esx', ESX],
    ['standalone', STANDALONE]
  ] as const)(
    'runs every %s scenario in the %s run and skips, loudly, every other one',
    async (mode, own) => {
      const { lines, result } = await printed(mode);
      const others = registered.length - own;
      expect(result).toEqual({ passed: own, failed: 0, skipped: others });
      expect(lines.filter((l) => l.startsWith('integration: SKIP '))).toHaveLength(others);
      expect(lines.filter((l) => l.startsWith('ran '))).toHaveLength(own);
      for (const entry of registered) {
        const skipped = lines.some((l) => l.startsWith(`integration: SKIP ${entry.id}:`));
        expect(skipped, entry.id).toBe(entry.mode !== mode);
      }
    }
  );

  it('is what the packer reads from the source, id for id and mode for mode', () => {
    // The packer cannot import TypeScript, so it reads the declarations with a pattern. If the
    // two ever disagree, the wrapper's lists are for a different suite than the one that runs.
    const dir = resolvePath(__dirname, '../../integration/scenarios');
    const packed = scenarioIds(
      readdirSync(dir)
        .filter((name) => name.endsWith('.ts'))
        .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }))
    ) as Array<{ id: string; mode: string }>;
    const real = registered
      .map((e) => ({ id: e.id, mode: e.mode }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(packed).toEqual(real);
  });
});

describe('the console tap', () => {
  it('splits a print into clean lines, colour codes and blank lines dropped', () => {
    expect(consoleLines('^2[mica] schema is up to date.^7\n\n\u001b[31mred\u001b[0m\r\n')).toEqual([
      '[mica] schema is up to date.',
      'red'
    ]);
    expect(consoleLines(undefined)).toEqual([]);
  });

  it('reads only what was said after a mark, and skips its own channel', async () => {
    const tap = new ConsoleTap('script:mica-integration');
    tap.push('script:mica', '[mica] before\n');
    const mark = tap.mark();
    tap.push('script:mica-integration', 'integration: PASS x\n');
    tap.push('script:mica', '[mica] after\n');
    expect(tap.since(mark)).toEqual(['[mica] after']);
    const signal = { aborted: false };
    await expect(tap.waitFor(mark, /^\[mica\] after$/, 50, signal, 'it')).resolves.toBe(
      '[mica] after'
    );
    await expect(
      tap.waitFor(mark, /^\[mica\] before$/, 50, signal, 'the old line')
    ).rejects.toThrow(/no the old line within 50 ms; said: \[mica\] after/);
  });

  it("reads FXServer's console.error and console.warn lines as micaOS wrote them", () => {
    // MICA-302's first hoth run: keygen's refusal arrived as `Error: [micacrypt] …`, and a match
    // anchored on `[micacrypt]` waited out its whole timeout beside it.
    expect(
      consoleLines(
        'Error: [micacrypt] keygen refused: /k could not be written (Error: Access denied).'
      )
    ).toEqual(['[micacrypt] keygen refused: /k could not be written (Error: Access denied).']);
    expect(consoleLines('Warning: [micaOS] the key file is inside server-data.')).toEqual([
      '[micaOS] the key file is inside server-data.'
    ]);
    // Only before a tag: a line that merely says "Error:" keeps it.
    expect(consoleLines('Error: something without a tag')).toEqual([
      'Error: something without a tag'
    ]);
  });

  it("names oxmysql's and the runtime's lines about micaOS when the expected line never comes", async () => {
    const tap = new ConsoleTap('script:mica-integration');
    const mark = tap.mark();
    tap.push('script:oxmysql', 'mica was unable to complete a transaction!\n');
    tap.push(
      'citizen-scripting-node',
      "Filesystem write permission check from 'mica' for permission fs.write - write not allowed\n"
    );
    tap.push('script:other', 'unrelated chatter\n');
    await expect(
      tap.waitFor(mark, /^\[micaimport\] done$/, 30, { aborted: false }, 'the report')
    ).rejects.toThrow(
      /said: mica was unable to complete a transaction! \| Filesystem write permission check from 'mica'/
    );
  });
});

/**
 * MICA-492: the gate that fails a run on a failure micaOS caught and logged. What runs on the box
 * cannot be proven here; what can is that the tap keeps the lines the gate reads, that the judge
 * fails on any line no entry expects, and that the expected list cannot rot against the suite.
 */
describe('the failure lines the tap keeps', () => {
  const tap = () => new ConsoleTap('script:mica-integration');

  it("keeps micaOS's console.error lines whatever their wording, and failure-worded ones at any level", () => {
    const t = tap();
    t.push('script:mica', "Error: [micacrypt] keygen refused: the key id 'a/b' is not 1-16 of\n");
    t.push('script:mica', 'Warning: [glimpse] Could not withdraw post 4\n');
    t.push('script:mica', '[mica] the notification prune failed: boom\n');
    t.push('script:mica', 'Error: Error in mica:server:notes:create: boom\n');
    t.push('script:mica', '[mica] schema is up to date.\n');
    t.push('script:mica', 'Warning: [micaOS] the key file is inside server-data.\n');
    expect(t.failures().map((f) => f.raw)).toEqual([
      "Error: [micacrypt] keygen refused: the key id 'a/b' is not 1-16 of",
      'Warning: [glimpse] Could not withdraw post 4',
      '[mica] the notification prune failed: boom',
      'Error: Error in mica:server:notes:create: boom'
    ]);
    // `text` is the line as `since` hands it, the prefix gone before a tag only.
    expect(t.failures().map((f) => f.text)).toEqual([
      "[micacrypt] keygen refused: the key id 'a/b' is not 1-16 of",
      '[glimpse] Could not withdraw post 4',
      '[mica] the notification prune failed: boom',
      'Error: Error in mica:server:notes:create: boom'
    ]);
  });

  it("reads micaOS's channel only, never its own, qb's or ox's", () => {
    const t = tap();
    t.push('script:qb-core', 'Error: [qb-core] something failed\n');
    t.push('script:ox_inventory', '[ox_inventory] could not load item\n');
    t.push('script:mica-integration', 'Error: [mica] planted by the suite failed\n');
    t.push('citizen-scripting-node', 'Error: [mica] a runtime line failed\n');
    expect(t.failures()).toEqual([]);
  });

  it("reads a print's first line only, colour stripped, so a stack trace is not more failures", () => {
    const t = tap();
    t.push(
      'script:mica',
      '^1Error: [mica] a start-up job failed: boom^7\n    at x (y.js:1)\n[mica] retry failed\n'
    );
    expect(t.failures()).toEqual([
      {
        seq: 0,
        channel: 'script:mica',
        raw: 'Error: [mica] a start-up job failed: boom',
        text: '[mica] a start-up job failed: boom'
      }
    ]);
  });

  it('keeps every failure line past the window `since` drops the oldest lines from', () => {
    const t = tap();
    t.push('script:mica', 'Error: [mica] the first one failed\n');
    for (let i = 0; i < 20_500; i += 1) t.push('script:mica', `[mica] chatter ${i}\n`);
    t.push('script:mica', 'Error: [mica] the last one failed\n');
    expect(t.since(0)).not.toContain('[mica] the first one failed');
    expect(t.failures().map((f) => f.text)).toEqual([
      '[mica] the first one failed',
      '[mica] the last one failed'
    ]);
  });

  it('reads from a mark, and names the channel a line arrived on', () => {
    const t = tap();
    t.push('script:mica', 'Error: [mica] before failed\n');
    const mark = t.mark();
    t.push('script:mica', 'Error: [mica] after failed\n');
    t.push('script:other', '[mica] after failed\n');
    expect(t.failures(mark).map((f) => f.text)).toEqual(['[mica] after failed']);
    expect(t.channelsOf(mark, /after failed/)).toEqual(['script:mica', 'script:other']);
    expect(t.channelsOf(0, /never said/)).toEqual([]);
  });
});

describe('the log gate', () => {
  const line = (text: string, seq = 0): FailureLine => ({
    seq,
    channel: 'script:mica',
    raw: `Error: ${text}`,
    text
  });

  it('fails on any line no entry for the mode expects, and counts the ones it excuses', () => {
    const keygen = line("[micacrypt] keygen refused: the key id 'a/b' is not 1-16 of a-z", 1);
    const planted = line('[mica] the notification prune failed: boom', 2);
    const nophone = line('[mica] no phone to notify c1 on; dropping the row.', 3);

    const standalone = judgeFailures([keygen, planted, nophone], 'standalone');
    expect(standalone.unexpected).toEqual([planted, nophone]);
    expect(standalone.excused.map((e) => e.count)).toEqual([1, 0, 0, 0, 0, 0]);

    // An entry is the mode's only: esx expects the dropped notification, not the keygen refusal.
    const esx = judgeFailures([keygen, planted, nophone], 'esx');
    expect(esx.unexpected).toEqual([keygen, planted]);
    expect(esx.excused).toHaveLength(1);
    expect(esx.excused[0]?.count).toBe(1);

    expect(judgeFailures([], 'qbx')).toEqual({ unexpected: [], excused: [] });
  });

  it("excuses the Store's own warning for the redirected catalog, as hoth printed it", () => {
    // Verbatim from hoth's first gated run (MICA-492, run 1974), through the tap.
    const t = new ConsoleTap('script:mica-integration');
    t.push(
      'script:mica',
      'Warning: [micaOS] add-on catalog https://127.0.0.1:33577/addons/moved.json is unavailable: fetch failed: unexpected redirect\n'
    );
    // failing.json's warning has no failure word and is not at error level: never kept.
    t.push(
      'script:mica',
      'Warning: [micaOS] add-on catalog https://127.0.0.1:33577/addons/failing.json is unavailable: the host answered 500\n'
    );
    expect(t.failures()).toHaveLength(1);
    expect(judgeFailures(t.failures(), 'standalone').unexpected).toEqual([]);
    // Standalone's alone: the http scenarios do not run in qbx or esx.
    expect(judgeFailures(t.failures(), 'qbx').unexpected).toHaveLength(1);
  });

  it('does not excuse a line an entry only resembles', () => {
    // Anchored, and specific to the provocation: a keygen refusal for another reason, or an
    // upload to a real host, is a failure.
    const { unexpected } = judgeFailures(
      [
        line('[micacrypt] keygen refused: the key file could not be read'),
        line(
          '[micamedia] upload to cdn.example failed (500); the photo was stored in the database instead.'
        ),
        line('[mica] something else; [micahttp] webhook: the post to x failed: y'),
        line('[micahttp] catalog: https://x/addons/catalog.json (custom) is unavailable: 500'),
        line(
          '[micaOS] add-on catalog https://127.0.0.1:1/addons/catalog.json is unavailable: fetch failed: unexpected redirect'
        )
      ],
      'standalone'
    );
    expect(unexpected).toHaveLength(5);
  });

  it('names, for every entry, scenarios that exist and run in its modes, with a reason', () => {
    const byId = new Map(registered.map((entry) => [entry.id, entry.mode]));
    for (const entry of EXPECTED_FAILURES) {
      expect(entry.reason.length, entry.match.source).toBeGreaterThan(40);
      expect(entry.modes.length, entry.match.source).toBeGreaterThan(0);
      expect(entry.scenarios.length, entry.match.source).toBeGreaterThan(0);
      for (const id of entry.scenarios) {
        expect(byId.has(id), `${entry.match.source} names ${id}`).toBe(true);
        expect(entry.modes, `${id} runs in ${byId.get(id)}`).toContain(byId.get(id));
      }
    }
  });

  it('is one scenario per mode, each the last its run reaches', () => {
    expect(logGateScenarios.map((s) => s.mode).sort()).toEqual([...MODES].sort());
    for (const mode of MODES) {
      const own = registered.filter((entry) => entry.mode === mode);
      expect(own.at(-1)?.id, mode).toBe(`log-gate-${mode}-no-unexpected-failure-lines`);
    }
  });
});
