// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How TypeDoc types a `.svelte` import. MICA-516. Read only by `tsconfig.docs.json`, which
 * lists it under `files` so that it comes ahead of every other root.
 *
 * TypeDoc runs plain TypeScript 6, which cannot read a `.svelte` file, so an import like
 * `import Icon from './Icon.svelte'` in an app manifest takes its type from an ambient
 * `declare module '*.svelte'`. When several match, TypeScript uses the first in program
 * order. Without this file the docs program has two:
 *
 * - svelte's own, in `svelte/types/index.d.ts`: `LegacyComponentType`, which is assignable to
 *   the manifest's `icon: Component<any>`;
 * - `web/src/vite-env.d.ts`'s: `ComponentType<SvelteComponent>`, the Svelte 4 class type,
 *   which is not.
 *
 * svelte's normally comes first, so the docs built. `svelte-check --tsgo` (but not
 * `--tsgo-experimental-api`) removes it, overwriting that file inside `node_modules` with
 * blanks so that its content mapper alone decides what a `.svelte` file is. After any such
 * run, `vite-env.d.ts`'s declaration is the first left, and `pnpm docs:sdk` failed with TS2322
 * on every manifest's `icon` and on `music`'s widget `load`. A fresh install passed and a
 * checked tree failed, with no file in the repo changed between the two.
 *
 * This declaration is the Svelte 5 type, the one the manifest asks for. It imports `svelte`,
 * so svelte's own file still comes before it and wins while it is intact. Once svelte-check
 * has removed svelte's declaration, this one is first, and the result no longer depends on
 * which tool last touched `node_modules`.
 */
declare module '*.svelte' {
  import type { Component } from 'svelte';
  const component: Component<any>;
  export default component;
}
