// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AddOnConstants } from './messages';
import { numberFormat, toNumberFormat } from '../seam/numberFormat';

// MICA-16 step 4: the numeric/shape constants the shell hands over at hydrate — defaults
// and bounds that are not worth a round trip (and, unlike storage, never change mid-session).

let current: AddOnConstants | undefined;

export function setConstants(c: AddOnConstants): void {
  current = c;
  // MICA-445: here rather than in `boot.ts`, so every path that hydrates a frame — boot,
  // and `mountAddon` in a test — formats numbers the way the shell said. Sanitized, since
  // it arrived over `postMessage`; absent (an older shell) is `''`.
  numberFormat.set(toNumberFormat(c.numberFormat));
}

export function constants(): AddOnConstants {
  if (!current) throw new Error('[micaOS] add-on constants used before bootAddOn() ran.');
  return current;
}
