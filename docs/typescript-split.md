# TypeScript is split by package, and why it stays that way

This repo runs **three TypeScript compilers at once**: 7.0, a 7.1 beta and 6.0.
AGENTS.md §3 is the rule that follows from it; this file is the reasoning
underneath, and the list of things that bite when you assume one compiler checks
everything.

| Package                     | Version                | Checked by                                       |
| --------------------------- | ---------------------- | ------------------------------------------------ |
| root (`client/`, `server/`) | **7.0** (Go-native)    | `tsc --noEmit -p <target>/tsconfig.json`         |
| `web/`                      | **7.1 beta** + **6**   | `svelte-check` on 7.1; `tsconfig.node.json` on 6 |
| `sdk/`                      | **7.1 beta** + **7.0** | `svelte-check` whole; root `tsc` over pure core  |

Deliberate, not drift. `web/` and `sdk/` each carry two installs in their
`package.json`: `@typescript/native` (an alias for `typescript@7.1.0-beta`),
which `svelte-check --tsgo-experimental-api` checks with, and `typescript`
`~6.0.3`. The beta is dev tooling and ships to nobody. The add-on template
(`tools/addon-template/package.json`) stays on TS 6 with no flag, so add-on
authors are not handed a beta compiler.

- **Do not "align" the versions**, and do not remove TS 6 as a leftover.
  `svelte-check`'s tsgo modes want 6 and 7 side by side, `typescript-eslint`
  caps its peer below 6.1, and `web/`'s `tsconfig.node.json` step (the two Vite
  configs) stays on 6. 7.1's bare `typescript` import returns only a version
  string; its API lives under `typescript/sync`, `typescript/async` and friends.
- **A bare `tsc` in `web/` or `sdk/` is the 7.1 beta.** The alias ships its own
  `tsc` bin and it wins `node_modules/.bin/tsc`, while `require('typescript')`
  still answers 6.0. That is why `web/package.json`'s `check` script spells out
  `node node_modules/typescript/bin/tsc`: shortened to `tsc`, the step changes
  compiler without saying so.
- **The flag is `--tsgo-experimental-api`, never plain `--tsgo`.** `--tsgo`
  never loads a `.svelte` file outside the package, so every `@mica/sdk`
  component `web/` renders goes through the ambient shim with its props
  unchecked: a pass that checked nothing.
- **`sdk/`'s non-Svelte `.ts` files are _also_ checked by root's TS 7.0**
  (`sdk/tsconfig.tsc.json`, run by `typecheck:sdk` — MICA-184). Additive, not a
  partition: `svelte-check` still covers the package whole, so a file leaving
  the 7.0 set loses that second pass, never checking. **That drift is silent in
  both directions** — `svelte/types` declares `*.svelte` ambiently, so `tsc`
  does _not_ error on a component import. `scripts/check-sdk-partition.js`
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
is not used.

The split collapses when `svelte-check`, `svelte2tsx` and `typescript-eslint`
load 7.1's API **and** 7.1 is stable. Until both hold, the flag is experimental
and the compiler under it is a beta. At that point TS 6 and the
`@typescript/native` alias go, and this file goes with AGENTS.md §3. Root's
`typescript-ast-parser` alias, which is TS 6 for the scripts and tests that walk
an AST, has to move to the new API first.
