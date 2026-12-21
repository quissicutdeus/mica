# svelte-check's plain --tsgo needs a content mapper, and caches on its own

Found 2026-12-21 on MICA-515, svelte-check 4.8.1 with TypeScript 7.1.2 as the
`@typescript/native` alias and 6.0.3 as `typescript`.

Swapping `--tsgo-experimental-api` for `--tsgo` alone does not check Svelte at
all. On TypeScript 7.1 `--tsgo` runs the native `tsc` CLI, which reads `.svelte`
files only through a tsconfig `contentMappers` entry, and neither `web/` nor
`sdk/` has one. It fails loudly, which is the good half: exit 1 in under a
second, one `FAILURE` saying no Svelte file is in the program, then ~100
`ComponentType<SvelteComponent>` errors from the ambient `*.svelte` shim. A
planted error in a `.ts` file lands in the hidden "... and N more"; one in a
`.svelte` file never appears.

With `@sveltejs/ts-content-mapper` installed in the package and
`"contentMappers": [{ "package": "@sveltejs/ts-content-mapper" }]` at the top
level of `web/tsconfig.app.json` and `sdk/tsconfig.json`, `--tsgo` was 0/0 on a
clean tree and caught the three MICA-486 plants (a wrong prop on an SDK `Button`
rendered in `web/`, a `.ts` error in `web/`, a comparison error inside an SDK
`.svelte`) at the same line, column and message as the old flag, warm and cold.
Cold it ran about 13% faster in `web/` and 18% in `sdk/`.

Three things the flag swap does not say:

- **The two modes cannot share a tsconfig.** With `contentMappers` present,
  `--tsgo-experimental-api` fails with "Content mappers require the
  '--runExternalCode' command line flag to be enabled." There is no rollback by
  flag alone.
- **It caches, and not where the lane protocol says to look.** Both tsconfigs
  set `incremental: true`, so `--tsgo` passes `--incremental true` and writes
  `node_modules/.svelte-check/ts7/<hash>.tsbuildinfo` in each package. Deleting
  `node_modules/.tmp/*.tsbuildinfo` (the MICA-237 advice) does not clear it.
- **TypeScript 6 stays.** The mapper's `svelte2tsx` peer resolves to the 6.0.3
  `typescript`, so dropping 6 needs more than this switch.

`pnpm docs:sdk` (typedoc on TS 6, run only by `docs.yml` on `main`) failed with
24 TS2322 shim errors on dev at 37f1ac51, before and independent of any of this.

**How to apply:** when MICA-515's switch is taken, it is four files plus the
lockfile, not a flag: the devDependency in `web/` and `sdk/`, both tsconfigs,
and both `check` scripts. Clear `node_modules/.svelte-check` before any
typecheck you report after a `.d.ts` change.
