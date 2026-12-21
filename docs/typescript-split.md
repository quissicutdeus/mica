# TypeScript is split by package, and why it stays that way

This repo runs **two TypeScript compilers at once**: 7.1 and 6.0. Until MICA-493
(2026-12-21) it was three, with root on 7.0 and a 7.1 beta under Svelte.
AGENTS.md §3 is the rule that follows from it; this file is the reasoning
underneath, and the list of things that bite when you assume one compiler checks
everything.

| Package                     | Version             | Checked by                                       |
| --------------------------- | ------------------- | ------------------------------------------------ |
| root (`client/`, `server/`) | **7.1** (Go-native) | `tsc --noEmit -p <target>/tsconfig.json`         |
| `web/`                      | **7.1** + **6**     | `svelte-check` on 7.1; `tsconfig.node.json` on 6 |
| `sdk/`                      | **7.1** + **6**     | `svelte-check` whole; root `tsc` over pure core  |

Deliberate, not drift. `web/` and `sdk/` each carry two installs in their
`package.json`: `@typescript/native` (an alias for `typescript@7.1.2`), which
`svelte-check --tsgo` checks with, and `typescript` `~6.0.3`. It is dev tooling
and ships to nobody. The add-on template (`tools/addon-template/package.json`)
stays on TS 6 with no flag, so add-on authors are not handed a second compiler.

- **Do not "align" the versions**, and do not remove TS 6 as a leftover.
  `typescript-eslint` caps its peer below 6.1, and `web/`'s `tsconfig.node.json`
  step (the two Vite configs) stays on 6. 7.1's bare `typescript` import returns
  only a version string; its API lives under `typescript/sync`,
  `typescript/async` and friends.
- **A bare `tsc` in `web/` or `sdk/` is 7.1, not 6.** The alias ships its own
  `tsc` bin and it wins `node_modules/.bin/tsc`, while `require('typescript')`
  still answers 6.0. That is why `web/package.json`'s `check` script spells out
  `node node_modules/typescript/bin/tsc`: shortened to `tsc`, the step changes
  compiler without saying so.
- **Plain `--tsgo` checks Svelte only through the content mapper.** The
  top-level `contentMappers` entry for `@sveltejs/ts-content-mapper` in
  `web/tsconfig.app.json` and `sdk/tsconfig.json` is what puts `.svelte` files
  in the program. Without it `--tsgo` puts none there and every `@mica/sdk`
  component `web/` renders goes through the ambient shim, props unchecked; on
  4.8.1 it now fails ("No Svelte file is part of the TypeScript program") rather
  than passing empty, but do not remove the entry to "simplify" the config. With
  the entry present, the old `--tsgo-experimental-api` flag refuses to run, so
  there is no rollback by flag alone. `--tsgo` caches build info in each
  package's `node_modules/.svelte-check/ts7/`. It also **rewrites the installed
  svelte package**: each run replaces `svelte/types/index.d.ts` under
  `node_modules/.pnpm/` with a copy whose ambient `declare module '*.svelte'` is
  blanked, so a TS 6 tool that reads it afterwards (TypeDoc,
  `typescript-eslint`) falls back to `web/src/vite-env.d.ts`'s Svelte 4
  `ComponentType`. It replaces the file rather than writing through it, so the
  pnpm store's hardlinked copy is untouched, and a reinstall does not undo it.
  `web/scripts/typedoc-svelte.d.ts` gives TypeDoc a Svelte 5 declaration first
  for that reason (MICA-516).
- **`sdk/`'s non-Svelte `.ts` files are _also_ checked by root's TS 7.1**
  (`sdk/tsconfig.tsc.json`, run by `typecheck:sdk` — MICA-184). Additive, not a
  partition: `svelte-check` still covers the package whole, so a file leaving
  the root `tsc` set loses that second pass, never checking. **That drift is
  silent in both directions** — `svelte/types` declares `*.svelte` ambiently, so
  `tsc` does _not_ error on a component import. `scripts/check-sdk-partition.js`
  derives the split and is the only thing that reports it; it runs first.
- **A pass in `web/` says nothing about `client/` or `server/`.** The compiler,
  target and ambient types all differ. `server/` runs on Node 22 and targets
  ES2023; `client/` stays ES2021, because FiveM's client V8 is not Node
  (MICA-199).
- **`@shared/types` is a tsconfig path alias, not a workspace package.** It
  appears in no `dependencies` block and `pnpm add @shared/types` will fail. TS
  7 removed `baseUrl`, so path mappings in `client/` and `server/` must be
  relative to their own tsconfig.
- **`client/` and `server/` are plain directories**, not workspace packages —
  they share root's `node_modules`. `web/`, `sdk/` and `shared/` are the
  workspace packages (`pnpm-workspace.yaml`).
- **Editor errors may disagree with CLI errors** in `web/` and `sdk/`. **The CLI
  is authoritative**; the restart that fixes it is in
  [`docs/dev-loop.md`](dev-loop.md).

## What was done, and what collapses the split

MICA-486 (2026-12-01) moved Svelte type-checking in `web/` and `sdk/` to 7.1's
native API, on `svelte-check` 4.7.8. In a trial on 4.7.9, planted errors (a
wrong prop on an SDK component rendered in `web/`, a type error in a `web/`
`.ts` file, one inside an SDK `.svelte` file) were each reported with the
message TS 6 gives, and the check ran about twice as fast; the wrong prop was
caught again on 4.7.8 as shipped. An earlier trial on 2026-10-28, with
`svelte-check` 4.7.7, found `--tsgo-experimental-api` crashing on start and
`--tsgo` skipping `.svelte` files outside the package, which is why the latter
was not used until MICA-515 gave it a content mapper.

7.1 is stable, and since MICA-493 (2026-12-21) every TS 7 here is 7.1.2, so root
and Svelte run one compiler. Renovate now moves the alias too: its `<7` hold
matched `matchPackageNames: ['typescript']`, which also caught the alias, whose
package name is `typescript`; it matches on `matchDepNames` instead.

What is left is TS 6, and it goes when `svelte-check`, `svelte2tsx` and
`typescript-eslint` all load 7.1's API without TS 6 installed beside them.
`typescript-eslint` is the holdout: 8.76 caps its peer below 6.1, and its
experimental TS 7.1 backend (8.73+, typescript-eslint #10940) still needs TS 6
and does not support `extraFileExtensions`, so it cannot lint a `.svelte` file.
MICA-514 (2026-12-21) tried it on `sdk/`'s `.ts`-only lint section: the same
findings, but every cold run 10–20% slower, so it was dropped.

`svelte-check` 4.8.1's help calls `--tsgo-experimental-api` legacy and points
7.1 at plain `--tsgo`. MICA-515 (2026-12-21) retested it: plain `--tsgo` alone
puts no `.svelte` file in the program, fails in under a second, and misses all
three planted errors above. It needs a `contentMappers` entry for
`@sveltejs/ts-content-mapper` in the tsconfig. With one, it caught all three at
the same line and message and ran about 15% faster, but the old flag then
refuses to run. It was adopted the same day; the bullet above is the rule that
came out of it. `svelte-check`'s help says the 7.1 path needs no TS 6, but
nothing here has run it without TS 6 installed. Once `typescript-eslint` holds
too, TS 6 and the `@typescript/native` alias go, and this file goes with
AGENTS.md §3. Root's `typescript-ast-parser` alias, which is TS 6 for the
scripts and tests that walk an AST, has to move to the new API first.
