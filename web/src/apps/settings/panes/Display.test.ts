// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * Settings > Display's app icon shape (MICA-444). In-process facets, standing in for the
 * shell (MICA-172), so a click here is checked against the shell's own store, the one the
 * launcher and dock draw from, not against Settings' mirror of the key.
 */
import '../../../host/registerFacets';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { registerMessages } from '@mica/sdk';
import en from '../locales/en.json';
import de from '../locales/de.json';
import Display from './Display.svelte';
import { iconShape, iconShapeSetting } from '../../../shell/state/iconShape';
import { chooseIconShape, iconShapeSetting as paneCopy } from '../iconShape';

registerMessages('settings', { en, de });

if (!Element.prototype.animate) {
  Element.prototype.animate = vi.fn().mockReturnValue({
    finished: Promise.resolve(),
    cancel: vi.fn(),
    finish: vi.fn()
  });
}

const buttons = (picker: HTMLElement) => Array.from(picker.querySelectorAll('button'));

describe('Display pane icon shape', () => {
  beforeEach(() => {
    iconShapeSetting.set('');
  });

  it('offers the four shapes, with the rounded square chosen by default', () => {
    const { getByTestId } = render(Display);
    const picker = getByTestId('icon-shape-picker');
    expect(buttons(picker).map((b) => b.textContent?.trim())).toEqual([
      'Rounded',
      'Circle',
      'Squircle',
      'Square'
    ]);
    expect(buttons(picker)[0].getAttribute('aria-pressed')).toBe('true');
  });

  it("reaches the shell's store, which is what the home screen draws", async () => {
    const { getByTestId } = render(Display);
    const circle = buttons(getByTestId('icon-shape-picker')).find(
      (b) => b.textContent?.trim() === 'Circle'
    );
    await fireEvent.click(circle!);

    expect(get(iconShapeSetting)).toBe('circle');
    expect(get(iconShape)).toBe('circle');
    expect(circle!.getAttribute('aria-pressed')).toBe('true');
  });

  it('leaves both copies alone for an id the shell refuses', () => {
    chooseIconShape('circle');
    chooseIconShape('hexagon');
    expect(get(iconShape)).toBe('circle');
    expect(get(paneCopy)).toBe('circle');
  });
});
