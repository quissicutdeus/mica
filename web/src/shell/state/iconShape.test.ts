// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-176: which facet set this file's subject resolves against. In-process, because a
 * unit test stands in for the shell.
 */
import '../../host/registerFacets';
import { describe, it, expect, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import {
  ICON_SHAPES,
  iconRadius,
  iconShape,
  iconShapeSetting,
  isIconShape,
  setIconShape
} from './iconShape';

/** MICA-444: the home screen's icon shape. */
describe('iconShape', () => {
  beforeEach(() => {
    iconShapeSetting.set('');
  });

  it('is the rounded square until the player chooses, and leaves the token alone', () => {
    expect(get(iconShape)).toBe('rounded');
    // `undefined`, not the 12px it is today: an override would pin the icons to a number
    // and stop a later change to `--radius-box` in `app.css` from reaching them.
    expect(get(iconRadius)).toBeUndefined();
  });

  it('offers exactly the four shapes the decision names', () => {
    expect([...ICON_SHAPES]).toEqual(['rounded', 'circle', 'squircle', 'square']);
  });

  it.each([
    ['circle', '50%'],
    ['squircle', '36%'],
    ['square', '0']
  ])('draws %s with a literal radius', (shape, radius) => {
    setIconShape(shape);
    expect(get(iconShape)).toBe(shape);
    expect(get(iconRadius)).toBe(radius);
  });

  it('keeps the squircle strictly between the rounded square and the circle at 56px', () => {
    // The rounded square is `--radius-md`, 12px, on the launcher's 56px tile. A squircle that
    // came out at 12px would be indistinguishable from it, and one at 28px would be a circle.
    setIconShape('squircle');
    const corner = (parseFloat(get(iconRadius) ?? '0') / 100) * 56;
    expect(corner).toBeGreaterThan(12);
    expect(corner).toBeLessThan(28);
  });

  it('ignores an unknown shape rather than storing it', () => {
    setIconShape('circle');
    setIconShape('hexagon');
    expect(get(iconShapeSetting)).toBe('circle');
    expect(isIconShape('hexagon')).toBe(false);
  });

  it('reads a stored unknown value as the default', () => {
    // What `sanitize` sees from a row an older or newer build wrote.
    iconShapeSetting.set('triangle');
    expect(get(iconShapeSetting)).toBe('');
    expect(get(iconShape)).toBe('rounded');
  });
});
