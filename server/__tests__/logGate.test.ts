// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { FAILURE_LINE, isFailureLine, unexpectedFailureLines } from '../../scripts/lib/log-gate.js';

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
    expect(isFailureLine("[mica] export 'CreateCall' threw:")).toBe(false);
    expect(isFailureLine('[mica] answering qb-phone events: mail')).toBe(false);
    expect(
      isFailureLine('[mica] 3 foreign key(s) from micaOS tables onto players still cascade')
    ).toBe(false);
    expect(
      isFailureLine('[mica] add-on service mail:send (owner) answered something that is not JSON')
    ).toBe(false);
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
    expect(endpoints).toContain('EXPECTED_FAILURE_LINES = []');
  });
});
