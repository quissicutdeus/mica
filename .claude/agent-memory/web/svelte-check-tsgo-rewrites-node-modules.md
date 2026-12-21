# `svelte-check --tsgo` rewrites svelte's types in `node_modules`

MICA-516. svelte-check 4.8's TypeScript 7 CLI backend (`--tsgo`,
`dist/src/ts7.js`, `patchSvelteAmbientDeclarations`) overwrites
`node_modules/.pnpm/svelte@*/node_modules/svelte/types/index.d.ts` on disk. It
blanks svelte's own `declare module '*.svelte'` with spaces, so that only its
content mapper decides what a `.svelte` file is. The file then has a link count
of 1 and is no longer the store's hardlink. `--tsgo-experimental-api` does not
do this.

Afterwards every TypeScript 6 consumer of the same `node_modules` (TypeDoc,
typescript-eslint) falls back to the next `*.svelte` declaration in program
order. For web that is `src/vite-env.d.ts`'s Svelte 4
`ComponentType<SvelteComponent>`, which is not assignable to the manifest's
`icon: Component<any>`. So `pnpm docs:sdk` passed on a fresh install and failed
with 24 TS2322 after any `--tsgo` run, with no repo file changed between the
two.

To check whether a tree is in that state, run `stat -c %h` on that file (1 means
rewritten) or read its line ~3566. `pnpm install --frozen-lockfile` does not
restore it, because pnpm does not re-verify file content. To get a clean tree
back, make a new worktree.

For an ambient pattern module, TypeScript 6 uses the first matching declaration
in program order, and a file's imports and references come before the file
itself. A shim placed first in `files` therefore only wins over declarations
that appear later.
