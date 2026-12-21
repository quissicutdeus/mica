# svelte-check's plain --tsgo needs a content mapper, and caches on its own

Found 2026-12-21 on MICA-515, svelte-check 4.8.1 with TypeScript 7.1.2 as the
`@typescript/native` alias and 6.0.3 as `typescript`. Adopted the same day:
`@sveltejs/ts-content-mapper` 0.2.1, exact, in `web/` and `sdk/`, a top-level
`"contentMappers": [{ "package": "@sveltejs/ts-content-mapper" }]` in
`web/tsconfig.app.json` and `sdk/tsconfig.json`, and both `check` scripts on
`--tsgo`.

On TypeScript 7.1 `--tsgo` runs the native `tsc` CLI, which reads `.svelte`
files only through that entry. With it, `--tsgo` was 0/0 on a clean tree and
caught the MICA-486 plants (a wrong `variant` on an SDK `Button` in
`settings/panes/AppInfo.svelte`, a `.ts` error in `web/src/services/bank.ts`, a
comparison in `sdk/ui/Avatar.svelte`) at the same line, column and message as
the old flag, warm and cold, from either package. A Svelte compiler warning
(`<img>` with no alt) is still reported and still fails `--fail-on-warnings`.
Cold it ran about 13% faster in `web/` and 18% in `sdk/`.

Every way to lose it is loud, which is why it was safe to take:

- **No entry:** exit 1 in under a second, one `FAILURE` saying no Svelte file is
  in the program, then the ambient `*.svelte` shim's TS2322s.
- **Entry, no package:** exit 1, `FAILURE` with TS18075 "could not be resolved".
- **Entry, old flag:** `--tsgo-experimental-api` exits 1 with "Content mappers
  require the '--runExternalCode' command line flag". No rollback by flag alone.
- **Entry seen by a bare 7.1 `tsc`:** TS18068, exit 2. So
  `sdk/tsconfig.tsc.json` (root's `tsc`) must never inherit it.
- **Entry gone, package kept:** knip reads `contentMappers` and `pnpm deadcode`
  reports the mapper as an unused devDependency in both packages. It needs no
  `ignoreDependencies` line, unlike `@typescript/native`.

The `COMPLETED N FILES` count is not comparable across flags: `--tsgo` counts
every file the native program lists (1276 in `web/`), the old flag ~275.

**The cache is new.** The old flag wrote no build info at all. Both tsconfigs
set `incremental: true`, so `--tsgo` writes
`node_modules/.svelte-check/ts7/<sha256>.tsbuildinfo` in each package. Deleting
`node_modules/.tmp/*.tsbuildinfo` (the MICA-237 advice) does not clear it. One
probe, a global `.d.ts` type changed and restored, found warm agreeing with cold
both ways. The `verify` job in `build-test.yml` caches `**/*.tsbuildinfo` with
restore-keys that fall back across shas, so CI likely restores this file too:
"CI has no cache" is not true of build info there.

**TypeScript 6 is not needed by this path.** The mapper imports
`svelte2tsx/tsgo`, which does not import `typescript`, and parses with the 7.1
it finds; the lockfile still links svelte2tsx's peer to 6.0.3, but nothing loads
it. svelte-check's own help says its 7.1 backend needs no 5 or 6. Not tried with
6 removed; `typescript-eslint` holds 6 regardless.

`pnpm docs:sdk` (TypeDoc on TS 6) exited 1 with 24 TS2322 shim errors in this
lane's worktree on clean c3dd4b1e and identically with the switch, while
MICA-516's lane got 0 on three fresh trees of the same sha. Unresolved when
written; do not read 24 as the base count without rerunning.

**How to apply:** clear `web/` and `sdk/` `node_modules/.svelte-check` along
with `node_modules/.tmp` before any typecheck you report after a `.d.ts` change.
