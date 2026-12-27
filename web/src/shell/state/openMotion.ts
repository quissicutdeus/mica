// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

declare global {
  interface Window {
    /** Set by the e2e fixture before the page loads. Nothing else sets it. */
    __MICA_STARTS_SETTLED__?: boolean;
  }
}

/**
 * The phone as it is once an open is over: no fly-in (or slide away, which is the same
 * transition), and no boot on the session's first open.
 *
 * For the browser suite only. Every spec sat through both, about a second and a quarter,
 * before its first click, which was over half of what a typical test took; the specs that are
 * about opening and booting still play them (`playOpening` in `e2e/support/test.ts`).
 * `import.meta.env.DEV` is replaced at build time, so a production bundle has no such switch.
 */
export const STARTS_SETTLED =
  import.meta.env.DEV && typeof window !== 'undefined' && window.__MICA_STARTS_SETTLED__ === true;

/**
 * The frames' `transition:fly`, on `PhoneFrame.svelte` and `TabletFrame.svelte`, and what waits
 * for it: the boot's logo, the background resident apps and the app preloads.
 */
export const OPEN_FLY_MS = STARTS_SETTLED ? 0 : 500;
