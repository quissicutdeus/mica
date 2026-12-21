// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { usePersisted, useDisplayWrite } from '@mica/sdk';

export const ICON_SHAPE_CHOICES = ['rounded', 'circle', 'squircle', 'square'] as const;

/** The shell's own rule (`shell/state/iconShape.ts`), restated: an app may not import it. */
const isChoice = (value: unknown): value is string =>
  (ICON_SHAPE_CHOICES as readonly unknown[]).includes(value);

/**
 * The home screen's icon shape (MICA-444), as Settings shows it: '' is the rounded square,
 * the phone's default. The write goes through `useDisplayWrite`, because a second
 * `usePersisted` instance of the same key does not tell the shell's copy, which is the one
 * the launcher draws from; the local store is set alongside so this pane's highlight
 * follows, as `frame.ts` does for the phone body.
 */
export const iconShapeSetting = usePersisted<string>('settings', 'iconShape', '', {
  sanitize: (stored) => (isChoice(stored) ? stored : '')
});

const { setIconShape } = useDisplayWrite();

/** Only an id the shell accepts reaches this pane's copy, so the highlight never lies. */
export const chooseIconShape = (id: string): void => {
  if (id !== '' && !isChoice(id)) return;
  setIconShape(id);
  iconShapeSetting.set(id);
};
