// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-176: which facet set this file's subject resolves against. A hook no longer
 * carries its facet — `src/main.ts` picks the in-process set for the shell and `bootAddOn`
 * picks the iframe twins for an add-on — so a test file, having neither entry point, says
 * which side it is standing in for. In-process, because a unit test stands in for the shell.
 */
import '../../web/src/host/registerFacets';
import { afterEach, describe, it, expect } from 'vitest';
import { get } from 'svelte/store';
import { locale, t } from '../i18n';
import { numberFormat, toNumberFormat } from '../host/seam/numberFormat';
import { constants, setConstants } from '../host/iframe/constants';
import type { AddOnConstants } from '../host/iframe/messages';
import { formatCurrency as fromIndex } from '../index';
import { formatCurrency as fromAddon } from '../addon';
import { formatNumber as numberFromIndex } from '../index';
import { formatNumber as numberFromAddon } from '../addon';
import {
  formatCurrency,
  formatDate,
  formatDuration,
  formatTimestamp,
  formatTime,
  formatRelativeTime
} from './formatters';

describe('formatters utility module', () => {
  describe('formatCurrency', () => {
    it('formats numbers with 2 decimal places and comma separators', () => {
      expect(formatCurrency(1234567.89)).toBe('1,234,567.89');
      expect(formatCurrency(0)).toBe('0.00');
      expect(formatCurrency(50)).toBe('50.00');
    });
  });

  // MICA-445. The player's number-format choice, not the language, decides the separators.
  describe('formatCurrency follows the number-format choice', () => {
    afterEach(() => {
      numberFormat.set('');
      locale.set('en');
    });

    it('flips with the choice, through both barrels', () => {
      for (const [barrel, format] of [
        ['@mica/sdk', fromIndex],
        ['@mica/sdk (add-on bundle)', fromAddon]
      ] as const) {
        numberFormat.set('en');
        expect(format(1234.5), barrel).toBe('1,234.50');
        numberFormat.set('de');
        expect(format(1234.5), barrel).toBe('1.234,50');
        numberFormat.set('');
        expect(format(1234.5), barrel).toBe('1,234.50');
      }
    });

    it('flips formatNumber with the choice, through both barrels', () => {
      for (const [barrel, format] of [
        ['@mica/sdk', numberFromIndex],
        ['@mica/sdk (add-on bundle)', numberFromAddon]
      ] as const) {
        numberFormat.set('en');
        expect(format(1234.5), barrel).toBe('1,234.5');
        expect(format(1.5, 2), barrel).toBe('1.50');
        expect(format(1536, 0), barrel).toBe('1,536');
        numberFormat.set('de');
        expect(format(1234.5), barrel).toBe('1.234,5');
        expect(format(1.5, 2), barrel).toBe('1,50');
        expect(format(1.25, 1), barrel).toBe('1,3');
        numberFormat.set('');
        locale.set('de');
        expect(format(1.5, 1), barrel).toBe('1,5');
        locale.set('en');
      }
    });

    it('clamps decimals to what Chromium 103 accepts, rather than throwing in a render', () => {
      numberFormat.set('en');
      for (const format of [numberFromIndex, numberFromAddon]) {
        expect(format(1.5, 21)).toBe(format(1.5, 20));
        expect(format(1.5, 21)).toBe('1.' + '5'.padEnd(20, '0'));
        expect(format(1.5, 25)).toBe(format(1.5, 20));
        expect(format(1.5, -1)).toBe('2');
        expect(format(1.5, -1)).toBe(format(1.5, 0));
        expect(format(1.23456, Number.NaN)).toBe(format(1.23456));
        expect(format(1.23456, Number.NaN)).toBe('1.235');
        expect(format(1.5, 2.7)).toBe('1.50');
        expect(format(1.5, Infinity)).toBe(format(1.5, 20));
      }
    });

    it('overrides the language for numbers only, both ways', () => {
      locale.set('de');
      expect(formatCurrency(1234.5)).toBe('1.234,50'); // '' follows the language
      numberFormat.set('en');
      expect(formatCurrency(1234.5)).toBe('1,234.50');
      expect(get(locale)).toBe('de');
      locale.set('en');
      numberFormat.set('de');
      expect(formatCurrency(1234.5)).toBe('1.234,50');
    });

    it("takes a frame's choice from the shell's hydrate constants", () => {
      const base = { clock: { is24Hour: false } } as unknown as AddOnConstants;
      setConstants({ ...base, numberFormat: 'de' });
      expect(fromAddon(1234.5)).toBe('1.234,50');
      // A shell older than MICA-445 sends none: follow the language.
      setConstants(base);
      expect(fromAddon(1234.5)).toBe('1,234.50');
      expect(constants()).toBe(base);
    });

    it('refuses a value it does not know, rather than formatting under it', () => {
      expect(toNumberFormat('fr')).toBe('');
      expect(toNumberFormat(1)).toBe('');
      expect(toNumberFormat('de')).toBe('de');
      const base = { clock: { is24Hour: false } } as unknown as AddOnConstants;
      setConstants({ ...base, numberFormat: 'xx' as never });
      expect(formatCurrency(1234.5)).toBe('1,234.50');
    });
  });

  describe('formatTimestamp', () => {
    it('converts unix timestamp seconds to a formatted date string', () => {
      const timestamp = 1609459200; // 2021-01-01T00:00:00Z
      const formatted = formatTimestamp(timestamp);
      expect(typeof formatted).toBe('string');
      expect(formatted.length).toBeGreaterThan(0);
    });
  });

  describe('formatTime', () => {
    it('returns empty string when input is undefined', () => {
      expect(formatTime()).toBe('');
    });

    it('formats valid date strings or Date objects', () => {
      const date = new Date('2026-07-24T14:30:00Z');
      const formatted = formatTime(date);
      expect(typeof formatted).toBe('string');
      expect(formatted.length).toBeGreaterThan(0);
    });
  });

  describe('formatRelativeTime', () => {
    it('returns empty string for empty inputs', () => {
      expect(formatRelativeTime('')).toBe('');
    });

    it('returns "Just now" for current timestamp', () => {
      const now = new Date();
      expect(formatRelativeTime(now)).toBe('Just now');
    });

    it('returns minutes ago for dates within the hour', () => {
      const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
      expect(formatRelativeTime(fiveMinsAgo)).toBe('5m ago');
    });

    it('returns hours ago for dates within 24 hours', () => {
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      expect(formatRelativeTime(threeHoursAgo)).toBe('3h ago');
    });

    it('returns "Yesterday" a day back and a date before that', () => {
      expect(formatRelativeTime(new Date(Date.now() - 30 * 60 * 60 * 1000))).toBe('Yesterday');
      const older = formatRelativeTime(new Date(Date.now() - 5 * 24 * 60 * 60 * 1000));
      expect(older).not.toMatch(/ago|Yesterday/);
      expect(older.length).toBeGreaterThan(0);
    });

    it('returns empty string for an unparseable date', () => {
      expect(formatRelativeTime('not a date')).toBe('');
    });

    describe('under the active locale (MICA-412)', () => {
      afterEach(() => locale.set('en'));

      it('answers in German when the phone is German', () => {
        locale.set('de');
        expect(formatRelativeTime(new Date())).toBe('Gerade eben');
        expect(formatRelativeTime(new Date(Date.now() - 5 * 60 * 1000))).toBe('vor 5 Min.');
        expect(formatRelativeTime(new Date(Date.now() - 3 * 60 * 60 * 1000))).toBe('vor 3 Std.');
        expect(formatRelativeTime(new Date(Date.now() - 30 * 60 * 60 * 1000))).toBe('Gestern');
      });

      it('words through the translator it is handed, so `$t` re-renders it', () => {
        const english = get(t);
        locale.set('de');
        const german = get(t);
        expect(german).not.toBe(english);
        const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
        expect(formatRelativeTime(fiveMinsAgo, english)).toBe('5m ago');
        expect(formatRelativeTime(fiveMinsAgo, german)).toBe('vor 5 Min.');
      });
    });
  });
});

describe('one cached Intl formatter per locale and option set (MICA-453)', () => {
  afterEach(() => locale.set('en'));

  const at = new Date('2026-07-24T14:30:00Z');

  it('formats exactly as toLocale*String did, and follows a locale switch both ways', () => {
    for (const tag of ['en', 'de', 'ja', 'en']) {
      locale.set(tag);
      expect(formatTime(at, false)).toBe(
        at.toLocaleTimeString(tag, { hour: 'numeric', minute: '2-digit' })
      );
      expect(formatDate(at)).toBe(
        at.toLocaleDateString(tag, { month: 'short', day: 'numeric', year: 'numeric' })
      );
      expect(formatTimestamp(at.getTime() / 1000)).toBe(at.toLocaleDateString(tag));
      const older = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      expect(formatRelativeTime(older)).toBe(
        older.toLocaleDateString(tag, { month: 'short', day: 'numeric' })
      );
    }
    locale.set('en');
    const english = formatDate(at);
    locale.set('de');
    expect(formatDate(at)).not.toBe(english);
  });

  it('picks the 24-hour form per call, whichever form ran before it', () => {
    const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    const twelve = at.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' });
    expect(formatTime(at, false)).toBe(twelve);
    expect(formatTime(at, true)).toBe(hhmm);
    expect(formatTime(at, false)).toBe(twelve);
    locale.set('de');
    expect(formatTime(at, true)).toBe(hhmm);
  });
});

describe('formatDuration', () => {
  it('reads as a track length, not a timestamp', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(9)).toBe('0:09');
    expect(formatDuration(95)).toBe('1:35');
    expect(formatDuration(600)).toBe('10:00');
  });

  it('grows an hours field only when there is one', () => {
    expect(formatDuration(3599)).toBe('59:59');
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3725)).toBe('1:02:05');
  });

  it('refuses to render nonsense as a time', () => {
    // The value arrives from the embed (`reportPlayerProgress`), so it is checked here too.
    expect(formatDuration(-1)).toBe('0:00');
    expect(formatDuration(Number.NaN)).toBe('0:00');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('0:00');
  });
});
