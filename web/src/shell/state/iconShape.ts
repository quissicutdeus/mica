// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { derived } from 'svelte/store';
import { usePersisted } from '../../../../sdk/host/usePersisted';

/**
 * The shape of the home screen's app icons (MICA-444): every launcher icon, the dock, the
 * drawer, folders and their popup, and the icon under a drag. Settings, the Store and
 * notifications draw app tiles too, and keep the phone's own `--radius-box`: this is a
 * choice about the home screen, not about every rectangle with an app's colour in it.
 *
 * **How it is drawn.** Inside `AppIcon` the tile is the only thing carrying `rounded-box`,
 * so each icon's wrapper overrides `--radius-box` for its own subtree and nothing else
 * moves. `border-radius` only, never `clip-path`: a clip would also cut the tile's
 * `shadow-elevation-3` away. Percentages scale with the tile, so the folder button's small
 * previews keep the shape of the icons they stand for.
 *
 * The squircle is an approximation. A true superellipse needs `clip-path: path()`, whose
 * coordinates are absolute and would not scale, or an SVG `clipPath`, which loses the
 * shadow. At 36% a 56px tile has 20px corners against the rounded square's 12px:
 * clearly rounder, clearly not a circle.
 *
 * The values are literals, set as an inline custom property. An inline `style` never
 * passes PostCSS (the `web` agent's notes), so a `var()` or a colour function there would
 * reach CEF 103 untouched; a length or a percentage is safe at any Chromium version.
 */
export const ICON_SHAPES = ['rounded', 'circle', 'squircle', 'square'] as const;
export type IconShape = (typeof ICON_SHAPES)[number];

export const isIconShape = (value: unknown): value is IconShape =>
  (ICON_SHAPES as readonly string[]).includes(value as string);

/** The player's choice; '' until they make one, which is the rounded square. */
export const iconShapeSetting = usePersisted<string>('settings', 'iconShape', '', {
  sanitize: (stored) => (isIconShape(stored) ? stored : '')
});

/** An unknown id is ignored rather than stored, as `setFrame` does. */
export const setIconShape = (shape: string): void => {
  if (shape === '' || isIconShape(shape)) iconShapeSetting.set(shape);
};

export const iconShape = derived(iconShapeSetting, ($setting): IconShape =>
  isIconShape($setting) ? $setting : 'rounded'
);

/**
 * The `--radius-box` override for an icon's subtree, or `undefined` for the rounded square,
 * which leaves the token alone so a change to the phone's own corner still reaches it.
 */
const RADIUS: Record<IconShape, string | undefined> = {
  rounded: undefined,
  circle: '50%',
  squircle: '36%',
  square: '0'
};

export const iconRadius = derived(iconShape, ($shape) => RADIUS[$shape]);
