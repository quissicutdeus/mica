// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { is24HourNow } from '../host/seam/clockPreference';
import { numberFormat, type NumberFormat } from '../host/seam/numberFormat';
import { locale, t as translator, type Translate } from '../i18n';
import '../ui/messages';

/**
 * Every `Intl` call below formats under the phone's locale (MICA-61), read at call time so
 * a component that re-renders on a locale change re-formats too. Before this, currency was
 * pinned to `en-US` and dates fell back to whatever the CEF process reported.
 *
 * **Read through a standing subscription, not `get()` per call (MICA-453).** `get()` on a
 * store subscribes and unsubscribes every time — and on `t`, a `derived` with nobody else
 * listening, rebuilds the translator too — once per row of every list that formats a
 * time. The subscription is taken on first use, never at module scope, and a store pushes
 * to its subscribers synchronously inside `set()`, so the value read here is the same one
 * `get()` would have returned at that instant: a locale switch is seen by the very next
 * call, as before.
 */
let currentLocale: string | undefined;
const activeLocale = (): string => {
  if (currentLocale === undefined) {
    locale.subscribe((value) => (currentLocale = value));
  }
  return currentLocale as string;
};

let currentTranslate: Translate | undefined;
const activeTranslate = (): Translate => {
  if (currentTranslate === undefined) {
    translator.subscribe((value) => (currentTranslate = value));
  }
  return currentTranslate as Translate;
};

/**
 * One `Intl` formatter per (locale, option set), built on first use (MICA-453).
 *
 * `toLocale*String(locale, options)` constructs a fresh `Intl.DateTimeFormat` on every call,
 * which is the expensive half of formatting — ~67 ms of a 50-row Messages thread open at 4x
 * CPU. The cache is keyed by the locale tag as well as the option set, so a locale switch
 * reaches a different formatter rather than a stale one. Output is unchanged: for each
 * option set below, `toLocale{Date,Time}String` and `Intl.DateTimeFormat#format` resolve the
 * same options (none of these sets triggers the date/time defaulting that differs between
 * them), and the 24-hour path in `formatTime` builds its string by hand and never reaches
 * here.
 */
const DATE_OPTIONS = {
  date: undefined,
  time: { hour: 'numeric', minute: '2-digit' },
  monthDay: { month: 'short', day: 'numeric' },
  monthDayYear: { month: 'short', day: 'numeric', year: 'numeric' }
} as const satisfies Record<string, Intl.DateTimeFormatOptions | undefined>;

type DateOptionSet = keyof typeof DATE_OPTIONS;

const dateFormats = new Map<string, Intl.DateTimeFormat>();
const dateFormat = (set: DateOptionSet): Intl.DateTimeFormat => {
  const active = activeLocale();
  const key = `${active}|${set}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(active, DATE_OPTIONS[set]);
    dateFormats.set(key, format);
  }
  return format;
};

/**
 * The tag numbers format under: the player's number-format choice when they made one,
 * else the language (MICA-445). Read through a standing subscription for the reason
 * `activeLocale` gives.
 */
let currentNumberFormat: NumberFormat | undefined;
const numberLocale = (): string => {
  if (currentNumberFormat === undefined) {
    numberFormat.subscribe((value) => (currentNumberFormat = value));
  }
  return currentNumberFormat || activeLocale();
};

const currencyFormats = new Map<string, Intl.NumberFormat>();

export function formatCurrency(amount: number): string {
  const active = numberLocale();
  let format = currencyFormats.get(active);
  if (!format) {
    format = new Intl.NumberFormat(active, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    currencyFormats.set(active, format);
  }
  return format.format(amount);
}

const numberFormats = new Map<string, Intl.NumberFormat>();

/** CEF's floor: Chromium 103's `Intl.NumberFormat` refuses more than 20 fraction digits. */
const MAX_FRACTION_DIGITS = 20;

const fractionDigits = (decimals: number | undefined): number | undefined =>
  decimals === undefined || Number.isNaN(decimals)
    ? undefined
    : Math.min(MAX_FRACTION_DIGITS, Math.max(0, Math.trunc(decimals)));

/**
 * A number for display, under the player's number-format choice (MICA-445) — `1,234.5` or
 * `1.234,5` — falling back to the language, as `formatCurrency` does.
 *
 * `decimals` fixes the fraction digits exactly, the way `toFixed` does: `formatNumber(1.5, 2)`
 * is `1.50` or `1,50`. Omitted, it is `Intl`'s default, up to three and no trailing zeros.
 * Always grouped, so it is for quantities, not for ids or years.
 *
 * `decimals` is truncated to an integer and clamped to 0–20, and `NaN` counts as omitted:
 * Chromium 103 throws a `RangeError` above 20 where a newer browser would not, and that
 * throw would land inside a render.
 */
export function formatNumber(value: number, decimals?: number): string {
  decimals = fractionDigits(decimals);
  const active = numberLocale();
  const key = `${active}|${decimals ?? ''}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(
      active,
      decimals === undefined
        ? undefined
        : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
    );
    numberFormats.set(key, format);
  }
  return format.format(value);
}

export function formatTimestamp(timestamp: number): string {
  return dateFormat('date').format(new Date(timestamp * 1000));
}

export function formatTime(isoString?: string | number | Date, override24Hour?: boolean): string {
  if (!isoString) return '';
  const date = isoString instanceof Date ? isoString : new Date(isoString);
  if (isNaN(date.getTime())) return '';

  const use24 = override24Hour ?? is24HourNow();

  if (use24) {
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `${hours}:${minutes}`;
  }

  return dateFormat('time').format(date);
}

/**
 * How long ago, in the phone's language: "Just now", "5m ago", "3h ago", "Yesterday", then
 * the date (MICA-412). The words are the `ui` catalog's (`ui.justNow`, `ui.minutesAgo`,
 * `ui.hoursAgo`, `ui.yesterday`), so an owner's `locales/` files translate them like any
 * other SDK string; the date past yesterday is `Intl` under the active locale.
 *
 * The catalog rather than `Intl.RelativeTimeFormat`: its narrow English differs between
 * Chromium 103's ICU and a current one ("5 min. ago" against "5m ago"), and a catalog
 * reads the same in game, in the dev browser and in a test.
 *
 * **Re-rendering on a locale switch:** called bare, it reads the locale when it runs, so a
 * template that calls it re-formats only when something else re-renders it. Pass the
 * translator — `formatRelativeTime(at, $t)`, `$t` from `useLocale()` — and the expression
 * depends on `$t`, which changes with the locale, so it re-formats on the switch.
 */
export function formatRelativeTime(dateStr: Date | string, t?: Translate): string {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return '';
  const translate = t ?? activeTranslate();
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.floor(diffMs / (1000 * 60));
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (minutes < 1) return translate('ui.justNow');
  if (minutes < 60) return translate('ui.minutesAgo', { minutes });
  if (hours < 24) return translate('ui.hoursAgo', { hours });
  if (days === 1) return translate('ui.yesterday');
  return dateFormat('monthDay').format(date);
}

export function formatDate(isoString?: string | number | Date): string {
  if (!isoString) return '';
  const date = isoString instanceof Date ? isoString : new Date(isoString);
  if (isNaN(date.getTime())) return '';
  return dateFormat('monthDayYear').format(date);
}

/**
 * Seconds as `m:ss`, or `h:mm:ss` past an hour. MICA-111.
 *
 * Here rather than inline in the Music app because a "how long" readout is not
 * app-specific: `MediaThumb` and the Phone app's call timer each wrote their own, and
 * separate copies are how surfaces end up disagreeing about what 90 seconds looks like.
 * Both read through this one now (MICA-417).
 */
export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const whole = Math.floor(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  return `${hours > 0 ? `${hours}:` : ''}${mm}:${String(seconds).padStart(2, '0')}`;
}
