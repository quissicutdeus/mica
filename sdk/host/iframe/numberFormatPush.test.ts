// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-445: an add-on frame that is already open follows a number-format change, the way
 * it follows a language change, rather than keeping the hydrate value until it reloads.
 *
 * Stands in for the frame: the transport is the frame's own, and jsdom's `window.parent`
 * is `window`, so a message whose `source` is `window` is one from the shell.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { createClientTransport } from './transport';
import { numberFormat } from '../seam/numberFormat';
import { formatCurrency, formatNumber } from '../../lib/formatters';
import { locale } from '../../i18n';

const fromShell = (data: unknown, source: MessageEventSource | null = window) =>
  window.dispatchEvent(new MessageEvent('message', { data, source }));

afterEach(() => {
  numberFormat.set('');
  locale.set('en');
});

describe("a live frame's number format (MICA-445)", () => {
  createClientTransport(window);

  it('follows a push from the shell without a reload', () => {
    expect(formatCurrency(1234.5)).toBe('1,234.50');
    fromShell({ kind: 'numberFormat', value: 'de' });
    expect(get(numberFormat)).toBe('de');
    expect(formatCurrency(1234.5)).toBe('1.234,50');
    expect(formatNumber(1.5, 1)).toBe('1,5');
    fromShell({ kind: 'numberFormat', value: '' });
    expect(formatCurrency(1234.5)).toBe('1,234.50');
  });

  it('sanitizes what arrived over postMessage', () => {
    fromShell({ kind: 'numberFormat', value: 'de' });
    fromShell({ kind: 'numberFormat', value: 'xx' });
    expect(get(numberFormat)).toBe('');
  });

  it('ignores the push from anything but the shell', () => {
    fromShell({ kind: 'numberFormat', value: 'de' }, null);
    expect(get(numberFormat)).toBe('');
  });
});
