// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { usePersisted, useLocale } from '@mica/sdk';

/**
 * The player's own language choice, as Settings shows it: '' is "Automatic". The same
 * persisted key `shell/state/locale.ts` resolves from, reached through the SDK rather than
 * by path because an app may not import shell state (AGENTS.md §2.7).
 */
export const localeSetting = usePersisted<string>('settings', 'locale', '');

/**
 * How numbers are written (MICA-445): '' follows the language, 'en' is 1,234.5 and 'de' is
 * 1.234,5. Read and written through `useLocale`, which hands Settings the shell's own store,
 * because a second `usePersisted` instance of the key would never tell the shell's copy,
 * the one the formatters follow.
 */
const { numberFormat, setNumberFormat } = useLocale();

export const numberFormatSetting = numberFormat;

export const NUMBER_FORMAT_CHOICES = ['', 'en', 'de'] as const;

export const chooseNumberFormat = (id: string): void => setNumberFormat(id);
