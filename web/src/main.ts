// SPDX-FileCopyrightText: 2025 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MICA-176. **First import, deliberately.** This is the shell's half of the SDK host
 * seam: it pulls every `host/facets/*` module onto the graph so each
 * self-registers into `sdk/host/current.ts`'s registry. An add-on's entry
 * (`bootAddOn`) imports `sdk/host/iframe/registerFacets` instead, and nothing else decides
 * which set a bundle contains — the `facetSwap()` resolver plugin that used to rewrite the
 * per-hook specifier is gone.
 *
 * It has to run before `./shell/Shell.svelte` below: ES imports evaluate in source order,
 * and anything in the shell graph that reads a facet while its own module is initialising
 * would otherwise hit `host facet '<name>' is not loaded`.
 */
import './host/registerFacets';
import { mount } from 'svelte';
import '@fontsource/roboto/300.css';
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto/700.css';
// MICA-172: a relative path rather than `@mica/sdk/app.css`, deliberately. Vite's
// string aliases match by prefix, so `@mica/sdk/app.css` would hit the `@mica/sdk/app`
// entry and resolve to `../sdk/app.ts.css`. The package's `exports` map does name the
// stylesheet, for a consumer resolving through node rather than through these aliases.
import '../../sdk/app.css';
import App from './shell/Shell.svelte';
import { installGlobalErrors } from './shell/globalErrors';
import { hostRuntime } from '@mica/sdk';
import { loadMockRegistry } from './nui/transport';

// Before mount, so a throw from the first render's event handlers is already covered. It
// cannot cover a throw while the imports above evaluate: that aborts this module first.
installGlobalErrors();

/**
 * MICA-452: the browser mocks are their own chunk, and in a plain browser (`pnpm dev`, the
 * demo, Playwright) the shell mounts only once it has loaded. In CEF the shell mounts
 * synchronously, exactly as before, and the chunk is never fetched.
 *
 * The wait is the ordering MICA-287 round 5 depends on, not a convenience:
 * `nui/mocks/services/settings.ts` snapshots `localStorage` as it evaluates, and that snapshot
 * has to precede everything the phone's own boot writes — all of which starts at mount. It
 * used to hold because the registry was a static import; now it holds because mount waits.
 * Module scope above writes no `mica:<app>:<key>` row (`mica_first_boot_time` is outside the
 * snapshot's shape), so evaluating after it changes nothing the snapshot reads.
 */
const mountShell = () =>
  mount(App, {
    target: document.getElementById('app')!
  });

// A failed chunk load still mounts — a blank page explains nothing — and says so; each send
// retries the import (`loadMockRegistry`) and fails loudly on its own if it is still gone.
const app =
  hostRuntime() === 'browser'
    ? loadMockRegistry().then(mountShell, (err: unknown) => {
        console.error('[main] browser mock registry failed to load; mounting without it', err);
        return mountShell();
      })
    : mountShell();

export default app;
