// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { addonOutput, defineAddonService } from '@mica/shared/addonService';

/** The server half `MountProbe.svelte` calls, for `mountAddon.test.ts`. */
export const probeService = defineAddonService({
  id: 'probe',
  actions: {
    list: { input: {}, output: addonOutput<{ id: number; text: string }[]>() },
    add: {
      input: { text: { type: 'string', min: 1, max: 20 } },
      output: addonOutput<{ id: number; text: string }>()
    }
  }
});
