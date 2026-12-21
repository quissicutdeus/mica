// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { usePersisted } from '../../../../sdk/host/usePersisted';
import {
  numberFormat,
  toNumberFormat,
  type NumberFormat
} from '../../../../sdk/host/seam/numberFormat';

/**
 * How the player writes numbers (MICA-445): `''` follows the language, `'en'` is 1,234.5,
 * `'de'` is 1.234,5. Persisted per player like the language it sits beside in Settings.
 *
 * This file is the only writer of the SDK's internal `numberFormat` store in the shell, the
 * same way `locale.ts`'s `effectiveLocale` feeds `locale`. A sandboxed add-on gets the value
 * as `constants.numberFormat` at boot instead (`IframeHostServer`'s `constantsFor`), so an
 * open frame keeps the old format until it is reopened, as with the 24-hour clock.
 */
export const numberFormatSetting = usePersisted<NumberFormat>('settings', 'numberFormat', '', {
  sanitize: toNumberFormat
});

numberFormatSetting.subscribe((next) => numberFormat.set(next));

/** Anything but the three values is ignored rather than stored, as `setFrame` does. */
export const setNumberFormat = (next: string): void => {
  const format = toNumberFormat(next);
  if (format === next) numberFormatSetting.set(format);
};
