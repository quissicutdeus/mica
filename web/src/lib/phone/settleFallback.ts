// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How long a drag-settle fallback timer waits (MICA-509).
 *
 * The shade, the control center, the drawer and the two swipeable rows each settle on
 * `transitionend`. Each one also keeps a timer for the release that plays no transition:
 * an overshoot drag already rests at the target, so it fires no event. The timer has to
 * fire after the transition it stands in for would have finished. Firing earlier cuts a
 * real transition short: the sheet unmounts mid-slide, or a row commits before it has left.
 *
 * Those timers were a hard-coded 250ms, chosen to sit "slightly after" a transition that
 * ran 150ms only because `.transition*` used to beat `duration-medium` on source order.
 * Once `duration-medium` applied at 250ms (MICA-509), the two tied. So the wait is now read
 * from the element itself, not copied from a token: whatever duration the cascade actually
 * resolves (the token, a later override, or the 1ms of reduced motion) is what the timer
 * outlasts, and the two cannot drift apart again.
 */

/** How far past the transition's own end the fallback fires. */
export const SETTLE_MARGIN_MS = 100;

/** One CSS `<time>` (`0.25s`, `250ms`) in milliseconds; anything unreadable is 0. */
const timeMs = (value: string): number => {
  const v = value.trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return 0;
  return v.endsWith('ms') ? n : v.endsWith('s') ? n * 1000 : 0;
};

const longest = (list: string): number =>
  list.split(',').reduce((max, item) => Math.max(max, timeMs(item)), 0);

/**
 * The longest transition `el` has right now, delay included, in milliseconds. It reads the
 * computed value, so call it after the class carrying the transition is on the element: in
 * a Svelte `$effect`, which runs after the template update, it is. The result is 0 with no
 * element, or where no stylesheet is loaded (jsdom).
 *
 * Longest duration plus longest delay, not each property's own pair. That can only
 * overestimate, which is the safe direction for a fallback.
 */
export function transitionMs(el: Element | null | undefined): number {
  if (!el || typeof getComputedStyle !== 'function') return 0;
  const style = getComputedStyle(el);
  return longest(style.transitionDuration) + longest(style.transitionDelay);
}

/** The fallback timer's delay for a transition on `el`. */
export const settleFallbackMs = (el: Element | null | undefined): number =>
  transitionMs(el) + SETTLE_MARGIN_MS;
