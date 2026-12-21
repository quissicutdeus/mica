// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import {
  errorLevelLine,
  FAILURE_LINE,
  isFailureLine,
  unexpectedFailureLines
} from '../../scripts/lib/log-gate.js';

/**
 * MICA-488: `test:endpoints` runs the shipped server unmodified, and a failure it catches and
 * logs — `[mica] the notification prune failed: …` — used to sail through a green run. The
 * matcher is pure, so the decision is decided here; the wiring cases hold the script to
 * consulting it, because a correct matcher proves nothing if the harness stops asking.
 */
describe('isFailureLine', () => {
  it('matches the failure lines the server logs and moves on from', () => {
    expect(
      isFailureLine('[mica] the notification prune failed: Error: Incorrect datetime value')
    ).toBe(true);
    expect(isFailureLine('[mica] a start-up job failed: boom')).toBe(true);
    expect(isFailureLine('[mica] purge for CIT_A failed on 1 table(s): mica_media')).toBe(true);
    expect(isFailureLine('[mica] the first-start schema check failed: ER 1146')).toBe(true);
    expect(isFailureLine('[mica] creating table failed (statement 2 of 5): boom')).toBe(true);
  });

  it('does not match the [mica] lines that are not failures', () => {
    expect(isFailureLine('[mica] applied migration 0015_expired')).toBe(false);
    expect(isFailureLine('[mica] answering qb-phone events: mail')).toBe(false);
    expect(
      isFailureLine('[mica] 3 foreign key(s) from micaOS tables onto players still cascade')
    ).toBe(false);
    expect(
      isFailureLine('[mica] add-on service mail:send (owner) answered something that is not JSON')
    ).toBe(false);
  });

  it('matches the other failure wordings, under any tag (MICA-491)', () => {
    expect(isFailureLine("[mica] export 'CreateCall' threw: Error: boom")).toBe(true);
    expect(isFailureLine('[mica] line 5550100 (taxi) threw: boom')).toBe(true);
    expect(isFailureLine('[mica] could not assign a phone number to CIT_A. They will have')).toBe(
      true
    );
    expect(isFailureLine('[mica] could not tell whether the database is current (boom);')).toBe(
      true
    );
    expect(isFailureLine('[notifications] retention prune failed: Error: boom')).toBe(true);
    expect(isFailureLine('[casino] could not settle stale crash round 4: boom')).toBe(true);
    expect(isFailureLine('[hodlr] buy debited 5 from CIT_A and could neither credit')).toBe(true);
    expect(isFailureLine('[mica] gave up assigning a phone number to CIT_A after 5')).toBe(true);
    expect(isFailureLine('Warning: [glimpse] Could not withdraw post 4')).toBe(true);
  });

  it('matches anything printed at error level, whatever its wording', () => {
    expect(isFailureLine(errorLevelLine('Error in mica:server:notes:create: boom'))).toBe(true);
    expect(isFailureLine(errorLevelLine('[BankingBridge] Error moving society money (5):'))).toBe(
      true
    );
    expect(isFailureLine(errorLevelLine('[mica] 3 foreign key(s) still cascade'))).toBe(true);
    // The same text at log level is a notice, not a failure.
    expect(isFailureLine('[mica] 3 foreign key(s) still cascade')).toBe(false);
  });

  it('matches only up to the first newline, so a stack trace cannot reach into it', () => {
    expect(isFailureLine('[mica] the notification prune failed:\n    at Query.execute')).toBe(true);
  });

  it('needs the [mica] prefix — a check line saying "failed" is not the server failing', () => {
    expect(FAILURE_LINE.test('the notification prune failed')).toBe(false);
    expect(isFailureLine('some check failed')).toBe(false);
  });
});

describe('unexpectedFailureLines', () => {
  const lines = [
    '[mica] applied migration 0015_expired',
    '[mica] the notification prune failed: Error: Incorrect datetime value',
    '[mica] a start-up job failed: boom'
  ];

  it('keeps every failure line when nothing is allowlisted', () => {
    expect(unexpectedFailureLines(lines)).toEqual([
      '[mica] the notification prune failed: Error: Incorrect datetime value',
      '[mica] a start-up job failed: boom'
    ]);
  });

  it('drops a line only when an allowlist entry is a substring of it', () => {
    expect(unexpectedFailureLines(lines, ['the notification prune failed'])).toEqual([
      '[mica] a start-up job failed: boom'
    ]);
    expect(unexpectedFailureLines(lines, ['prune'])).toEqual([
      '[mica] a start-up job failed: boom'
    ]);
  });

  it('an allowlist entry that matches nothing changes nothing', () => {
    expect(unexpectedFailureLines(lines, ['a line that never appears'])).toEqual(
      unexpectedFailureLines(lines)
    );
  });
});

describe('wiring', () => {
  const endpoints = readFileSync('scripts/test-endpoints.js', 'utf8');

  it('test-endpoints.js consults the matcher and fails on what it finds', () => {
    expect(endpoints).toContain("from './lib/log-gate.js'");
    expect(endpoints).toContain('unexpectedFailureLines(logged, EXPECTED_FAILURE_LINES)');
  });

  it('test-endpoints.js tags a console.error line as FXServer prints one, so its level counts', () => {
    expect(endpoints).toContain("logged.push(level === 'error' ? errorLevelLine(text) : text)");
  });

  it('every EXPECTED_FAILURE_LINES entry carries a reason', () => {
    const block = endpoints.slice(endpoints.indexOf('const EXPECTED_FAILURE_LINES = ['));
    const entries = block.slice(0, block.indexOf('];')).split('\n').slice(1);
    // Any quote: a double-quoted or template entry was invisible to a `'`-only match, so neither
    // the count nor its reason was ever checked.
    const literals = entries.filter((line) => /^\s*['"`]/.test(line));
    expect(literals).toHaveLength(5);
    for (const literal of literals) {
      expect(entries[entries.indexOf(literal) - 1]).toMatch(/^\s*\/\//);
    }
  });
});

/**
 * MICA-491: the gate must not miss a phrasing.
 *
 * Each entry stands for exactly one call site: an entry ending in `…` matches a site whose
 * literal starts with the rest, any other must equal it (`'[micaOS] X'` is a literal that is
 * nothing but a template, `'<no literal>'` a site with none), and every site is claimed by one
 * entry and every entry by one site. So a new `console.warn` beside a reviewed one — even one
 * that reads the same, even another helper's bare `console.warn(line)` — has no entry left and
 * fails. A `console.error` is caught by its level, always;
 * a `console.warn` only by its wording, so every `console.warn` in `server/` either reads as a
 * failure or is listed here as reviewed, with why it is not one. A new warning, or a changed
 * one, fails this until someone decides which it is. (A `console.log` worded as a failure is
 * caught too; one that is not is outside every gate, as a notice should be.)
 */
const REVIEWED_WARNINGS: [file: string, text: string][] = [
  // Refusals of bad input, said once; the refusal is the behaviour.
  ['server/lib/attachments.ts', '[attachments] Dropped attachment X: not an active photo…'],
  ['server/lib/shell.ts', '[mica] ignored QBCore:Server:OnPlayerLoaded from source X…'],
  ['server/lib/replyShape.ts', '[mica] X replied outside its contract…'],
  ['server/services/Phone.ts', '[mica] X joined call X through pma-voice without being placed…'],
  // An operator's convar that is not a value: fallback named, at start-up.
  ['server/lib/contentRetention.ts', "[mica] X is 'X', which is not a number of days…"],
  ['server/lib/deviceItem.ts', "[mica] X is set to 'X', which is not an item name…"],
  ['server/lib/framework/standalone.ts', "[FrameworkBridge] X is set to 'X', which is neither…"],
  ['server/lib/schemaBootstrap.ts', "[mica] X is set to 'X', which is neither on nor off…"],
  ['server/services/DarkchatMessages.ts', "[darkchat] X is 'X', which is not a whole number…"],
  ['server/services/Lockscreen.ts', "[micaOS] X is 'X', which is not a power of…"],
  ['server/services/Source.ts', "[micaOS] X is 'X', which is not an https:// address…"],
  ['server/lib/ownerConfig.ts', '[micaOS] X: ignoring …'],
  ['server/lib/ownerConfig.ts', '[micaOS] X'],
  ['server/lib/ownerConfig.ts', '[micaOS] mica_default_contacts: X. New phones start…'],
  ['server/lib/locales.ts', '[micaOS] locales: X…'],
  // How this server is set up, said once: standalone, ESX's build, encryption off.
  ['server/lib/contentCipher.ts', '[micaOS] X'],
  ['server/lib/contentCipher.ts', '[micaOS] content encryption off…'],
  ['server/lib/framework/esx.ts', '[FrameworkBridge] This es_extended build exposes neither…'],
  ['server/lib/framework/standalone.ts', '[FrameworkBridge] X was called for source X…'],
  [
    'server/lib/framework/standalone.ts',
    '[FrameworkBridge] This server is running standalone, so…'
  ],
  [
    'server/lib/framework/standalone.ts',
    '[FrameworkBridge] This server is running standalone and…'
  ],
  ['server/lib/framework/runtime.ts', "[FrameworkBridge] No inventory resource could remove 'X'…"],
  ['server/migrations/0004_citizenid_widens_on_esx.ts', '[mica] this server runs without qb…'],
  ['server/services/PlacesLive.ts', '[micaOS] X'],
  ['server/services/Store.ts', '[micaOS] add-on catalog X is unavailable…'],
  // Retention and sweeps reporting what they will do or chose not to do, by design.
  ['server/lib/contentRetention.ts', '[mica] retention: X X rows are older than…'],
  ['server/lib/contentRetention.ts', '[X] retention reached X rows in…'],
  ['server/lib/sweep/owner.ts', '[X] no qb core and no es_extended answered yet…'],
  ['server/lib/sweep/owner.ts', '[X] X is empty or unreadable…'],
  ['server/lib/sweep/owner.ts', '[X] none of the sampled characters exist in X…'],
  ['server/services/Devices.ts', '[mica] X has X X rows from before a character had one…'],
  ['server/services/Darkchat.ts', '[darkchat] channel X: ownership did not settle…'],
  ['server/services/PhoneNumbers.ts', "[mica] the framework's number X for X is already on…"],
  // A helper's `console.warn(line)`: the text is built by its callers, so no literal is here
  // to read. Those lines are judged at run time by their wording only.
  ['server/lib/contentCipher.ts', '<no literal>'],
  ['server/lib/contentRetention.ts', '<no literal>'],
  ['server/lib/deviceItem.ts', '<no literal>'],
  ['server/lib/mediaHost.ts', '<no literal>'],
  ['server/services/PhoneNumbers.ts', '<no literal>'],
  ['server/services/Source.ts', '<no literal>']
];

const serverSources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : serverSources(full);
    return full.endsWith('.ts') ? [full] : [];
  });

/** Each `console.warn` call site's leading literal, `${…}` read as `X`; null when there is none. */
const warnSites = (): [file: string, text: string][] =>
  serverSources('server')
    .sort()
    .flatMap((file) =>
      [
        ...readFileSync(file, 'utf8').matchAll(
          /console\.warn\(\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")?/g
        )
      ].map((match): [string, string] => [
        file.split(path.sep).join('/'),
        match[1] === undefined ? '<no literal>' : match[1].slice(1, -1).replace(/\$\{[^}]*\}/g, 'X')
      ])
    );

describe('every console.warn in server/ is judged', () => {
  const matches = (entry: string, text: string) =>
    entry.endsWith('…') ? text.startsWith(entry.slice(0, -1)) : text === entry;

  it('reads as a failure, or is a reviewed notice, one entry per call site', () => {
    const sites = warnSites();
    expect(sites.length).toBeGreaterThan(40);
    const unclaimed = sites.filter(([, text]) => !isFailureLine(text));
    const orphans: string[] = [];
    // Exact entries first, so a prefix entry never takes the site an exact one names.
    const ordered = [...REVIEWED_WARNINGS].sort(
      ([, a], [, b]) => Number(a.endsWith('…')) - Number(b.endsWith('…'))
    );
    for (const [file, entry] of ordered) {
      const at = unclaimed.findIndex(
        ([siteFile, text]) => siteFile === file && matches(entry, text)
      );
      if (at === -1) orphans.push(`${file}: ${entry}`);
      else unclaimed.splice(at, 1);
    }
    // A site no entry claimed is unreviewed; an entry no site claimed outlived its warning.
    expect(unclaimed).toEqual([]);
    expect(orphans).toEqual([]);
  });
});
