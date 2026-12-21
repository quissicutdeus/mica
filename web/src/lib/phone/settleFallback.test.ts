// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { SETTLE_MARGIN_MS, settleFallbackMs, transitionMs } from './settleFallback';

const withTransition = (duration: string, delay = ''): HTMLElement => {
  const el = document.createElement('div');
  el.style.transitionDuration = duration;
  if (delay) el.style.transitionDelay = delay;
  document.body.append(el);
  return el;
};

describe('settleFallback (MICA-509)', () => {
  it('reads seconds and milliseconds alike', () => {
    expect(transitionMs(withTransition('0.25s'))).toBe(250);
    expect(transitionMs(withTransition('250ms'))).toBe(250);
  });

  it('takes the longest entry of a list, plus the longest delay', () => {
    expect(transitionMs(withTransition('150ms, 0.4s, 0s', '50ms, 0s'))).toBe(450);
  });

  it('is 0 with no element and with no transition', () => {
    expect(transitionMs(null)).toBe(0);
    expect(transitionMs(document.createElement('div'))).toBe(0);
  });

  // The regression itself: a 250ms transition guarded by a 250ms timer fires the fallback
  // at the same instant the transition ends, not after it.
  it('always fires strictly after the transition it guards', () => {
    for (const d of ['100ms', '0.25s', '1ms', '600ms']) {
      const el = withTransition(d);
      expect(settleFallbackMs(el)).toBe(transitionMs(el) + SETTLE_MARGIN_MS);
      expect(settleFallbackMs(el)).toBeGreaterThan(transitionMs(el));
    }
  });
});
