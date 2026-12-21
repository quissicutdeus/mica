// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-445: numbers inside translated strings follow the player's number-format choice —
 * but only where a number is a quantity. Driven through both barrels, since an add-on's
 * `$t` and a core app's are the same code reached two ways.
 *
 * In-process facets, because a unit test stands in for the shell (see `formatters.test.ts`).
 */
import '../web/src/host/registerFacets';
import { afterEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { __resetMessages, locale } from './i18n';
import { numberFormat, type NumberFormat } from './host/seam/numberFormat';
import * as core from './index';
import * as addon from './addon';

const BARRELS = [
  ['@mica/sdk', core],
  ['@mica/sdk (add-on bundle)', addon]
] as const;

const CHOICES: readonly NumberFormat[] = ['', 'en', 'de'];

const register = (registerMessages: typeof core.registerMessages) =>
  registerMessages('probe', {
    en: {
      photo: 'Photo {id}',
      ratio: '{ratio}× payout',
      'items.one': '{count} item',
      'items.other': '{count} items'
    }
  });

afterEach(() => {
  __resetMessages();
  numberFormat.set('');
  locale.set('en');
});

describe('numeric params under the number-format choice (MICA-445)', () => {
  for (const [barrel, sdk] of BARRELS) {
    describe(barrel, () => {
      it('leaves an integer param byte-identical under every choice — an id is not a count', () => {
        register(sdk.registerMessages);
        for (const choice of CHOICES) {
          numberFormat.set(choice);
          expect(get(sdk.t)('probe.photo', { id: 1234 }), choice).toBe('Photo 1234');
          expect(get(sdk.t)('probe.photo', { id: 2026 }), choice).toBe('Photo 2026');
        }
      });

      it("groups plural's count under the choice", () => {
        register(sdk.registerMessages);
        numberFormat.set('en');
        expect(sdk.plural('probe.items', 1234)).toBe('1,234 items');
        numberFormat.set('de');
        expect(sdk.plural('probe.items', 1234)).toBe('1.234 items');
        expect(sdk.plural('probe.items', 1)).toBe('1 item');
        // '' follows the language.
        numberFormat.set('');
        expect(sdk.plural('probe.items', 1234)).toBe('1,234 items');
      });

      it("flips a non-integer param's decimal mark, and nothing else", () => {
        register(sdk.registerMessages);
        numberFormat.set('en');
        expect(get(sdk.t)('probe.ratio', { ratio: 1.5 })).toBe('1.5× payout');
        numberFormat.set('de');
        expect(get(sdk.t)('probe.ratio', { ratio: 1.5 })).toBe('1,5× payout');
        // No rounding and no grouping: `String()`'s digits, only the mark swapped.
        expect(get(sdk.t)('probe.ratio', { ratio: 12345.678901 })).toBe('12345,678901× payout');
      });

      it('re-derives $t when the choice changes, so a screen re-renders', () => {
        register(sdk.registerMessages);
        const seen: string[] = [];
        const stop = sdk.t.subscribe(($t) => seen.push($t('probe.ratio', { ratio: 0.5 })));
        numberFormat.set('de');
        stop();
        expect(seen).toEqual(['0.5× payout', '0,5× payout']);
      });
    });
  }
});
