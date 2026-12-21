import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';

/**
 * `pnpm test`: your screen in a unit test, against the stand-in phone `mountAddon` gives it.
 *
 * Its own file rather than `vite.config.ts`, which is the bundle build and refuses
 * `@mica/sdk/dev` outside development; Vitest reads this one and never that.
 *
 * - `jsdom`, because a screen needs a DOM to mount into.
 * - The `browser` condition, so `svelte` resolves to its client build: without it `mount`
 *   throws, since Node's build of Svelte only renders to a string.
 * - `@mica/*` inlined: both packages ship TypeScript source, and Node refuses to strip types
 *   from a file under `node_modules`, so Vitest has to transform them itself.
 */
export default defineConfig({
  plugins: [svelte()],
  resolve: { conditions: ['browser'] },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
    server: { deps: { inline: [/@mica\//] } }
  }
});
