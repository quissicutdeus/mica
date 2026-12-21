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
import { numberFormat } from '../../../../sdk/host/seam/numberFormat';
import { formatCurrency, useLocale } from '@mica/sdk';
import { numberFormatSetting, setNumberFormat } from './numberFormat';

/** MICA-445: the player's number format, and the shell as the SDK store's only writer. */
describe('numberFormat', () => {
  beforeEach(() => {
    numberFormatSetting.set('');
  });

  it('follows the language until the player chooses', () => {
    expect(get(numberFormatSetting)).toBe('');
    expect(get(numberFormat)).toBe('');
  });

  it('feeds the SDK store, which is what the formatters read', () => {
    setNumberFormat('de');
    expect(get(numberFormat)).toBe('de');
    // The grouping and decimal marks are the whole point; the currency symbol's placement
    // is `Intl`'s business under the chosen tag, so match the digits only.
    expect(formatCurrency(1234.5)).toMatch(/1\.234,50/);

    setNumberFormat('en');
    expect(get(numberFormat)).toBe('en');
    expect(formatCurrency(1234.5)).toMatch(/1,234\.50/);
  });

  it('ignores anything but the three choices rather than storing it', () => {
    setNumberFormat('de');
    setNumberFormat('fr');
    expect(get(numberFormatSetting)).toBe('de');
  });

  it('reads a stored unknown value as following the language', () => {
    numberFormatSetting.set('xx' as never);
    expect(get(numberFormatSetting)).toBe('');
    expect(get(numberFormat)).toBe('');
  });

  it("is what Settings' setter reaches through the SDK", () => {
    // Settings is an app and cannot import this module; its write goes through `useLocale`.
    // A second `usePersisted` of the key would not reach this store, which is the reason
    // the setter exists at all.
    useLocale().setNumberFormat('de');
    expect(get(numberFormatSetting)).toBe('de');
    expect(get(numberFormat)).toBe('de');
  });
});
