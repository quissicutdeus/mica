// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * Settings > Language's number format (MICA-445). In-process facets, standing in for the
 * shell (MICA-172), so a click here is checked against the shell's own store, the one the
 * formatters follow, not against Settings' mirror of the key.
 */
import '../../../host/registerFacets';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { registerMessages } from '@mica/sdk';
import en from '../locales/en.json';
import de from '../locales/de.json';
import Language from './Language.svelte';
import { numberFormatSetting } from '../../../shell/state/numberFormat';
import { numberFormat } from '../../../../../sdk/host/seam/numberFormat';

registerMessages('settings', { en, de });

describe('Language pane number format', () => {
  beforeEach(() => {
    numberFormatSetting.set('');
  });

  it('offers Automatic and the two formats, by example', () => {
    const { getByTestId } = render(Language);
    const picker = getByTestId('number-format-picker');
    const labels = Array.from(picker.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(labels).toEqual(['Automatic', '1,234.5', '1.234,5']);
  });

  it("reaches the shell's store, which is what formats money", async () => {
    const { getByTestId } = render(Language);
    const picker = getByTestId('number-format-picker');
    const comma = Array.from(picker.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '1.234,5'
    );
    await fireEvent.click(comma!);

    expect(get(numberFormatSetting)).toBe('de');
    expect(get(numberFormat)).toBe('de');
    expect(comma!.getAttribute('aria-pressed')).toBe('true');
  });
});
