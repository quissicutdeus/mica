// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { writable } from 'svelte/store';

/**
 * How this player writes numbers, and the one store behind it (MICA-445).
 *
 * `''` follows the phone's language; `'en'` is 1,234.5 and `'de'` is 1.234,5. Each value is
 * also the `Intl` tag `formatCurrency` formats under, so the choice is a locale swap for
 * numbers only — translations and dates keep the language.
 *
 * **Not exported from any entry point**, on purpose and on the same terms as
 * `clockPreference.ts`: `sdk/host/index.ts` globs `host/*.ts`, not `host/seam/*.ts`, and
 * nothing re-exports this. `publicSurface.test.ts` would report it if that changed.
 *
 * Written by one place on each side, as `locale` is:
 *
 * - the shell's `web/src/shell/state/numberFormat.ts`, from the persisted
 *   `settings.numberFormat`;
 * - a sandboxed frame's boot, from `constants.numberFormat`, which the shell fills at
 *   hydrate. A constant rather than a facet member because `formatCurrency` reads it
 *   synchronously on first paint, which no subscribe reply is in time for (the reasoning
 *   `iframe/shims/time.ts` gives for `is24Hour`). So an already-open frame keeps the old
 *   format until it is reopened.
 */
export type NumberFormat = '' | 'en' | 'de';

/** Every value the store may hold, `''` first, for a sanitizer or a picker. */
export const NUMBER_FORMATS: readonly NumberFormat[] = ['', 'en', 'de'];

/** Anything else becomes `''`, "follow the language". */
export const toNumberFormat = (raw: unknown): NumberFormat =>
  NUMBER_FORMATS.find((format) => format === raw) ?? '';

/** @internal The active choice. Seeded `''`, which is what the phone did before MICA-445. */
export const numberFormat = writable<NumberFormat>('');
