// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blankComments } from './checks/source.js';

/**
 * A `duration-*` or `ease-*` class has to win over the `.transition*` class beside it
 * (MICA-509).
 *
 * Every `.transition*` utility sets its own default `transition-duration` and
 * `transition-timing-function`, and each one is a single-class selector, the same
 * specificity as `.duration-short`. So the cascade settles it by source order alone, and
 * for as long as the duration and easing classes sat above the transitions they did
 * nothing: every call site asking for `duration-medium ease-emphasized` ran 150ms on the
 * default curve, and nothing in the suite or the browser said so.
 *
 * Read as rule order rather than computed style because that is what decides it. jsdom
 * does not run this cascade faithfully enough to be trusted with it, and port 4173 (where
 * a computed-style spec would run) belongs to the e2e lane.
 */

const CSS = blankComments(readFileSync(join(__dirname, 'app-utilities.css'), 'utf8'));

interface Rule {
  selector: string;
  body: string;
  index: number;
}

/** Innermost `selector { body }` pairs, in source order. Nested rules come out flat. */
const rules: Rule[] = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selector: m[1].trim(),
  body: m[2],
  index: m.index ?? 0
}));

const sets = (rule: Rule, property: string): boolean =>
  new RegExp(`(^|[;\\s])${property}\\s*:`).test(rule.body);

/** A class an author adds to pick a timing: `.duration-short`, `.ease-standard`, … */
const isOverride = (rule: Rule): boolean => /^\.(duration|ease)-/.test(rule.selector);

describe('transition timing utilities', () => {
  const timing = ['transition-duration', 'transition-timing-function'];
  const defaults = rules.filter((r) => !isOverride(r) && timing.some((p) => sets(r, p)));
  const overrides = rules.filter((r) => isOverride(r) && timing.some((p) => sets(r, p)));

  it('finds the rules it judges', () => {
    // Without these the ordering check below passes over two empty lists.
    expect(defaults.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        '.transition',
        '.transition-all',
        '.transition-colors',
        '.transition-opacity',
        '.transition-transform',
        '.transition-transform-opacity'
      ])
    );
    expect(overrides.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        '.duration-medium',
        '.duration-short',
        '.ease-emphasized',
        '.ease-standard'
      ])
    );
  });

  it('declares every duration and easing class after every rule that sets a default', () => {
    const lastDefault = Math.max(...defaults.map((r) => r.index));
    const early = overrides.filter((r) => r.index < lastDefault).map((r) => r.selector);
    const last = defaults.find((r) => r.index === lastDefault)?.selector;

    expect(
      early,
      `these sort above \`${last}\`, which sets its own duration or curve at equal ` +
        `specificity, so beside it they would never apply — move them below it`
    ).toEqual([]);
  });
});
