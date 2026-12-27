# The local dev/verify loop

`pnpm verify` is the gate that decides whether a change is done (AGENTS.md §9).
It is not the thing to run after every edit — a cold run costs minutes, most of
it e2e and a production build you don't need feedback on yet. This doc is the
fast path underneath it, and the ticket that produced it: MICA-29.

## `pnpm dev`, and why e2e no longer needs it warm

Start one once per session and leave it running in its own terminal, for
manually poking at the phone in a browser while you work:

```sh
pnpm dev
```

This used to matter for e2e too — Playwright's
`webServer.reuseExistingServer: true` would reuse whatever `pnpm dev` had warm
on port 5173, because the dev server compiles modules on demand and a cold graph
took about 2.5 minutes to warm. MICA-36 replaced that:
`web/playwright.config.ts`'s `webServer` now runs `pnpm build:e2e` (a real
build, not `vite dev`) and serves the result with `vite preview` on **4173**,
deliberately off the dev port, with `reuseExistingServer: false` and
`--strictPort`. There is no on-demand compilation left to warm — the build
itself is a one-time, low-double-digit-second step before any test runs, not a
multi-minute tax — and it never looks at 5173 or at whatever `pnpm dev` is
doing. A `pnpm dev` session and an e2e run are now fully independent; one being
warm or cold has no effect on the other.

`pnpm dev:check` still fails fast with a clear message if nothing is listening
on 5173, which is useful before you start manually driving the phone in a
browser — but it buys you nothing before `pnpm test:e2e` or `pnpm verify`
anymore, since neither one touches that port:

```text
$ pnpm dev:check
Nothing is listening on 5173.

Run `pnpm dev` in another terminal and leave it running for the session if you
want to manually drive the phone in a browser. It has no effect on `pnpm test:e2e`
or `pnpm verify`, which build and serve their own copy independently of this port.
```

### When port 4173 is already held

`--strictPort` means a port somebody else has is a loud bind failure rather than
Vite's usual silent fallback to 4174, which is what you want: a suite quietly
testing a stale build on another port is worse than one that refuses to start.

Before MICA-296, the holder could be a `vite preview` orphaned by the run before
it: `webServer.command` ran preview through `pnpm preview`, a run-script wrapper
that spawns vite as a child instead of exec'ing into it, so Playwright's SIGTERM
to the process it spawned never reached that child — it survived, reparented to
init, still bound to 4173, and the _next_ run's strictPort bind failed here. The
command now `exec`s the vite binary directly so the pid Playwright signals is
the pid holding the port; a stale holder from this cause should not recur. If
one is still there from a run predating the fix, find it with
`ss -ltnp | grep 4173` (confirm its `cwd` is your worktree before killing it —
never a bare `pkill -f`, which can match its own shell) and kill it by pid.

If it is genuinely stuck after that, the holder may be a **Windows-side**
process — under WSL2, `ss` and `netstat` inside the guest do not see those, so
the port looks free from every tool you would reach for first:

```sh
netstat.exe -ano | grep 4173
```

**This is an environment collision, not a repo defect.** Report it and stop. Do
not "fix" it by changing the port or `web/playwright.config.ts`.

## The fast loop for one file or feature

None of these need the full suite:

| What changed           | Command                                                 |
| ---------------------- | ------------------------------------------------------- |
| One web unit test      | `pnpm --filter web exec vitest run <path>`              |
| One server/client test | `pnpm exec vitest run <path>` (root `vitest.config.ts`) |
| One e2e spec           | `pnpm --filter web exec playwright test <path>`         |
| Types, one target      | `pnpm typecheck:client` · `:server` · `:web`            |
| Formatting             | `pnpm format`                                           |

### What an e2e spec starts from

The phone starts **already open**: no fly-in and no boot screen, which cost
every page load over a second (`web/src/shell/state/openMotion.ts`). `page.goto`
and `page.reload` return once the shell is listening, so an event sent on the
next line arrives. A spec about the opening itself says so with
`test.use({ playOpening: true })`, and then waits for whatever it needs.

Nothing is traced as the suite runs. `pnpm test:e2e` runs whatever failed once
more, only to record it, and the traces are in `web/playwright-report/traced`;
that second run never changes the result. For a spec you are running yourself,
set `E2E_TRACE=1`.

### When every e2e spec fails at once

Since MICA-195, `web/e2e/support/test.ts` wraps Playwright's `test` for every
spec and fails a test if a NUI failure reached the console during it: a
`[MockRegistry] No handler found` throw, or
`fetchNui('x') failed; using the default value`. A mock missing for a route the
shell **preloads** at boot therefore fails every spec in the suite, not one.
When two hundred tests go red together, read the first message rather than the
count; it names the action, and the fix is one entry in that service's
`web/src/nui/mocks/services/<service>.ts`. A spec that provokes a failure on
purpose says so with `test.use({ allowNuiFailures: true })`. Other uncaught page
errors are recorded as annotations, not failures, until MICA-206 and MICA-207
land.

## `pnpm check:fast` — the named middle ground

Format, full typecheck (all three targets — this repo runs two different
TypeScript versions, see AGENTS.md §3, so a partial typecheck proves nothing
about the other two), and **only the unit tests affected by your uncommitted
changes**, via Vitest's built-in `--changed` (a git-diff-based test selector, no
custom script needed):

```sh
pnpm check:fast
```

No full suite, no build, no e2e, no `deadcode`. This is what the pre-push hook
runs now (`simple-git-hooks.pre-push` in `package.json`) — `pnpm verify:quick`
still exists for CI and for an explicit check before opening a PR, but a hook
that fires on every `git push` doesn't need to run a full production build and
`knip` every time; that's what CI is for.

**Caveat, worth knowing rather than being surprised by:** `--changed` narrows
correctly for ordinary source/test edits (measured: a 3-file change dropped the
web suite from 958 tests / ~112s to 38 tests / ~4.6s), but it falls back to
running the _entire_ suite the moment `package.json`, a lockfile, or
`vite.config.ts` is part of your diff — `web/vite.config.ts` reads
`../package.json` for version metadata, so Vite/Vitest treat a change there as
invalidating the whole dependency graph rather than risk skipping something.
That's the correct call for Vitest to make, not a bug in this script — it just
means `check:fast` runs at full-suite speed while you're mid-edit on a
`package.json` (exactly the case that built this doc). It goes back to being
fast again once that edit is the only thing left uncommitted... or, in practice,
once you commit it.

## Why `pnpm test:unit` (the full one) takes as long as it does

Originally profiled during MICA-29 at ~112s for the `web` project, ~70s of that
being jsdom environment creation/teardown. Two follow-up tickets acted on that
finding:

**MICA-32 tried swapping the DOM implementation** (`jsdom` → `happy-dom`, the
usual faster alternative for a Vitest suite) and reverted it. It really was
faster — the environment phase roughly halved — but it broke `lib/markdown.ts`'s
DOMPurify-based XSS sanitization silently: a `<script>` tag, an `onerror`
handler, and an `<a href>` link all passed straight through un-stripped under
happy-dom, where jsdom correctly strips them, and nothing about that failure was
loud enough to trust switching wholesale. `jsdom` stays the DOM implementation.

**MICA-32 also found the actual fix**, once the diagnosis moved from "which DOM
implementation" to "how many files pay for one at all": most test files in this
suite never touch the DOM. `environment: 'node'` (`web/vite.config.ts`) is now
the _default_ — essentially free to set up — and a file opts into a real `jsdom`
with a `// @vitest-environment jsdom` docblock as its first line. Getting the
classification wrong is loud and immediate
(`ReferenceError: document is not defined`) rather than a silent behavior
change, which is what made this safe to adopt where swapping DOM implementations
wasn't. Net effect: the full `web` suite dropped from ~112s to ~78s, with zero
behavioral risk — every file that touches the DOM still gets a real one. (That
took the suite from ~112s to ~78s at the time. Parallelism, below, took it the
rest of the way to ~12s.)

**`fileParallelism` is on again**, and it is the largest single win in this
loop: the `web` suite runs in ~12s where serialized it took ~70s.

It was off for a real race. `registry.ts` eagerly globs every app manifest
(pulling in the whole `sdk/components.ts` barrel), and under Vitest's parallel
file/worker model one jsdom-environment file could tear down while that module
graph was still resolving for another file in the same worker — an
`EnvironmentTeardownError` on a run where every assertion actually passed.

This page used to argue against turning it back on, in these words: _flipping it
back on to see whether the race is still live is exactly the kind of experiment
that can look safe for a dozen runs and then flake on CI._ That caution is worth
keeping in view rather than deleting, because it is still the right shape of
worry. Three things changed under it:

- **The exposure is much smaller.** MICA-32's own fix means only the ~69
  `@vitest-environment jsdom` files construct a DOM at all. The other ~57 are
  node-environment and were never able to hit a DOM teardown race.
- **Vitest is 4.1.11** now, not the version the race was diagnosed against.
- **The CI those flakes were seen on has itself been overhauled** since —
  MICA-76 took the actions to current versions and added the caching that was
  missing. A good part of what the caution was protecting against was the
  runners, not the test suite, so "it might flake on CI" was a prediction about
  a CI that no longer exists in that form.

Measured before flipping it: five consecutive full runs, 127 files and 1063
tests each, no teardown error and no unhandled rejection. Five runs is still not
a proof about a race, so **if it does come back**, the fix is narrow and is
written beside the flag in `web/vite.config.ts`: give the jsdom files their own
Vitest project with `fileParallelism: false` and leave the node ones parallel.
Setting the flag back to `false` wholesale is the blunt version and costs the
whole minute again. The failure is loud and names `EnvironmentTeardownError`, so
you will not have to guess what happened.

**Adding a new test file:** default to no docblock (fast, `node`). Add
`// @vitest-environment jsdom` as the file's first line if it renders a Svelte
component, touches `document`/`window`/`localStorage` directly, or imports
something that eagerly does (the app registry is the one to watch for). If you
guess wrong, the test fails immediately and obviously — add the docblock and
move on.

## The database gates: `schema`, `endpoints`, and opt-in `migrations`

The unit suites mock `Database`, so a server change used to meet real SQL for
the first time in CI, after the push (MICA-465). `pnpm verify` now brings that
forward. Between `unit` and `e2e` it runs `pnpm test:schema` (~47s measured on a
warm image) and `pnpm test:endpoints` (~9s) whenever a database can be had:
`docker info` answers, or any of `MICA_DB_HOST`, `MICA_DB_PORT`, `MICA_DB_USER`
and `MICA_DB_PASSWORD` is set (`scripts/lib/db-gates.js`). `--quick` keeps them.
They are never cached, since a green run says nothing about the next database.

**NOT RUN is not a pass.** When no database can be had, each gate is printed in
yellow as `NOT RUN` with its reason, under a line saying that is not a pass and
that CI will run it. It is never omitted and never ticked: a gate that stays
silent when it cannot run reads as green, which is the failure this exists to
prevent. If you changed `server/` and saw NOT RUN, you have not run those gates.

`test:migrations` costs ~40s on a warm image and pulls `mariadb:11`, so it is
opt-in: `pnpm verify --migrations` runs it, and without the flag it is listed as
NOT RUN with that reminder. Run it when you touched `server/migrations/` or
anything a migration reads.

`--no-db` drops all three and lists them as skipped. It is for CI's `verify`
job, whose `schema` and `endpoints` jobs run the same scripts against a service
container; a developer's terminal should not pass it.

**`pnpm check:fast` and the pre-push hook run none of this.** They are the
unit-level loop; a change to a repository, a handler's SQL or a migration wants
`pnpm verify` (or the one script) before it is pushed.

The sections below describe the harnesses themselves.

## `pnpm test:migrations` — the versioned migrations, against a real database

Opt-in under `pnpm verify` (`--migrations`, above), and the one database gate
CI's `schema` job runs alongside the others. It needs Docker and pulls
`mariadb:11`.

```sh
pnpm test:migrations
```

It starts a throwaway MariaDB container on a free port, imports **both**
`mica.sql` and `mica.esx.sql`, seeds the states a live server can be in, runs
the migrations, and asserts the result. The container is removed afterwards,
including on failure.

### What it proves that `server/__tests__/` cannot

The unit suites mock `Database`, so a migration test there can assert SQL text
and call ordering and nothing else. That is blind to every question MySQL
answers: whether a statement parses, whether an `ALTER` succeeds against the
rows actually present, whether a constraint rejects what it should.

MICA-153 is the worked example. A draft of `0001` soft-closed its duplicate rows
instead of deleting them, and `UNIQUE (conversation_id, citizenid)` counts rows
rather than live rows — so `ADD UNIQUE KEY` aborted with ER 1062 on the first
database that had the duplicates the migration existed to remove. Every mocked
assertion passed. Re-introducing that bug today fails this harness on the
fixture named `3-CIT_VICTIM`, which is the whole argument for the file.

### `pnpm test:schema`, and the CI job that runs both

`scripts/test-schema.js` (MICA-203) takes the same harness one step further. For
each framework shape in turn it creates the owner table the way the framework
ships it — qb `players`, and ESX `users` with no explicit collation so it takes
the server default, which is the shape that refused a join in MICA-197 — imports
the matching `mica*.sql`, runs the migrator, seeds a few rows, and calls the
real repository methods that name an owner table
(`ConversationRepository.findForCitizen`, `findParticipantsForConversations`,
`PlayerDirectory.resolveByPhone` and the rest) through the bundled server code
with `oxmysql` stubbed by a real client. A statement that only fails against a
real schema fails here.

Both scripts accept a database from the environment instead of starting Docker:
set `MICA_DB_HOST`, `MICA_DB_PORT`, `MICA_DB_USER` and `MICA_DB_PASSWORD` and
they connect there; leave them unset and they start the throwaway container as
before. Neither has a "no database, nothing to do" branch — unreachable is
exit 1. That is what lets the `schema` job in
`.forgejo/workflows/build-test.yml` run both against a MariaDB service container
on every push, so each path is one script rather than a local one and a CI copy.
`pnpm verify` runs `test:schema` by default and `test:migrations` under
`--migrations`.

### It drives the real module, deliberately

`scripts/test-migrations.js` bundles `server/lib/migrations.ts` and
`server/migrations/` with esbuild, installs a real `mysql2` client as
`exports.oxmysql`, and calls the actual `runPendingMigrations`. So the ledger,
the oldest-first ordering, the `information_schema` guards and the
id-to-filename contract all run the way they run on a server.

**Do not "simplify" it into extracting the SQL and piping it to a client.** That
tests a transcription of the migration rather than the migration, which is how
the ER 1062 bug survived a manual check in the first place — the person running
it had hand-assembled the statements, so their idempotency result described
their shell history rather than the file on disk.

It also **regresses the schema before migrating**: `mica.sql` is generated from
the current declaration, so a fresh import already carries the unique key, and
both guards would find their work done and skip. The harness drops the unique
index, restores the old non-unique one and empties the ledger, so what it
migrates is a server that has genuinely never run this.

### A skip is never a pass

Every path that cannot do the work exits non-zero and says
`Nothing here is a pass`. Docker absent, daemon unreachable, container refusing
to start, schema failing to import — all failures, none of them silent, and
there is no branch that reports success having tested nothing.

The count is checked too: the run fails if fewer assertions execute than
expected, so a fixture that silently seeded nothing cannot print a pass. This is
the same reasoning as `changelog.test.ts`'s "the check fires, rather than merely
being configured".

### Adding a migration to it

The rows live in `seedBaselineRows` (`scripts/test-migrations.js`): the smallest
legal graph the rejection tests need, since the flattened baseline cannot hold
the duplicates the old fixtures once seeded. A new migration wants its own rows
and its own assertions; raise `MINIMUM_CHECKS` when you add them, or the new
checks are not actually required to run.

## `pnpm verify` runs its gates without `CLAUDECODE`

Some tools change behaviour when they detect an AI agent. svelte-check, with
`--output` unset, prints its `machine` format
(`COMPLETED n FILES 0 ERRORS 0 WARNINGS`) under `CLAUDECODE=1`, which every
Claude Code shell sets, and `human-verbose`
(`svelte-check found 0 errors and 0 warnings`) everywhere else. `std-env`, which
Vitest uses and Vite's toolchain reaches through `jiti`, checks `CLAUDECODE` and
`CLAUDE_CODE` too. So a `pnpm verify` an agent ran was not the run CI does:
`ac815c3d` passed locally on a test that matched the machine summary and failed
on CI.

`scripts/verify.js` therefore removes `CLAUDECODE` and `CLAUDE_CODE` from the
environment of every gate it starts (`scripts/lib/gate-env.js`), grandchildren
included, and says so once when it did:

```text
verify: removed CLAUDECODE, CLAUDE_CODE from the gates' environment, so the gates see what CI sees.
```

`--quick` takes the same path. `pnpm check:fast`, and so the pre-push hook, does
not: it is a plain `&&` chain and still runs with whatever the shell has. A test
should never assert on a tool's output format in any case; assert the exit code
or the result.

## Editor errors that disagree with the CLI

**The CLI is authoritative.** If `pnpm typecheck` is clean, the code is clean
regardless of editor squiggles (AGENTS.md §3).

It happens in `web/` and `sdk/` because the language service picks one
TypeScript for the whole workspace, while those packages run their own (§3). The
usual case is a stale cache after a type changed — adding a field to an
interface and then getting `ts(2353) 'x' does not exist in type` at a call site
that plainly has it.

Run **Svelte: Restart Language Server** for a `.svelte` file, or **TypeScript:
Restart TS Server** for a `.ts` one, before believing it.

### When the CLI itself is stale

`client/` and `server/` typecheck incrementally, with TS 7's build info in
`node_modules/.tmp/<target>.tsbuildinfo`. After a global declaration file is
added or edited (MICA-237 added `client/buildDefines.d.ts` and
`server/buildDefines.d.ts`), a warm run has been seen both to keep reporting
errors the new file fixed and to pass with a declaration deleted. Delete the
build info before a typecheck you are going to report on:

```sh
rm -rf node_modules/.tmp/*.tsbuildinfo web/node_modules/.svelte-check sdk/node_modules/.svelte-check && pnpm typecheck
```

`svelte-check --tsgo` keeps its own build info in each package's
`node_modules/.svelte-check/ts7/` since MICA-515, hence the second and third
paths. CI's verify job restores a `**/*.tsbuildinfo` cache across commits
(`build-test.yml`), so it is not guaranteed cold either; a cold local run is the
tiebreak.

## Playwright's per-test timeout, and its escape hatch

`web/playwright.config.ts` sets Playwright's own 30-second default
(`timeout: 30_000`). It was briefly 10s, on the reasoning that every test here
that passes does so in under ten and anything approaching thirty is a flake
failing anyway — which was true when measured serially and false under four
workers. A run at that width produced failures at 10.3s through 11.7s, none
hanging and none asserting anything false: the limit was sitting on them rather
than the other way round. The file's own comment carries the full math.

A test that legitimately needs longer than the default — not a flake, just a
test that does more — should still say so itself rather than move the suite-wide
number:

```ts
test('walks through every Settings screen and back', async ({ page }) => {
  test.setTimeout(20_000);
  // ...
});
```

## `lint` is ~2s here and was ~118s in CI, and the cache was the reason

`pnpm verify`'s `lint` gate is ~2-3s locally and cost **118s on every CI run** —
a third of a 316s job — while `.forgejo/workflows/build-test.yml` restored an
ESLint cache each time and its comment claimed a warm run took a second. Both
halves were true: the cache really was restored, and it really did match
nothing.

ESLint's default `cacheStrategy` is `metadata` — file mtime and size, not
content. `actions/checkout` writes every file fresh on every run, so every mtime
differed from the one in the restored cache and all ~865 files were re-linted
under a type-aware config. The cache was inert by construction, not stale or
mis-keyed, so nothing about it looked wrong from the outside.

Reproducing it locally takes one command, and is worth knowing because it is how
you would catch the next one of these:

```sh
cd web
pnpm exec eslint . --cache --cache-location node_modules/.cache/eslint/   # 2.7s
find src -type f \( -name '*.ts' -o -name '*.svelte' \) -exec touch {} +
pnpm exec eslint . --cache --cache-location node_modules/.cache/eslint/   # 122s
```

Not one byte changed between those two runs. `web`'s `lint` script now passes
`--cache-strategy content`, which hashes each file instead, and the same
touch-everything test costs 1.7s.

Prettier was checked the same way and does not have the problem: cold 8.2s, warm
1.9s, and still 1.9s after every mtime in the tree is rewritten.

**The general shape**, since this is the second cache in this repo to be
believed rather than measured: a cache that fails to hit is silent by design —
it just does the work — so "the cache is configured" and "the cache is working"
are different claims and only one of them is checkable. Time the gate.

## Pruning `.claude/worktrees/`

Agent worktrees accumulate. Each one holds a branch checked out, which is why
`git checkout MICA-136` can fail with "already checked out" on a ticket nobody
is working on any more — and why AGENTS.md §2.12 says to take the slugged form
(`MICA-136-player-loaded`) rather than fight it. That is the cheap fix. Removing
the worktree is the real one, and it is the step to be careful about.

**Never blanket-prune.** `git worktree prune` only removes entries whose
directory is already gone; `git worktree remove` on a live directory throws away
whatever is in it. Both are quiet about what they cost you. Walk them:

```sh
git worktree list

for d in .claude/worktrees/*/; do
  printf '\n== %s\n' "$d"
  git -C "$d" status --porcelain
  git -C "$d" log --oneline dev..HEAD
done
```

Two questions per worktree, and both have to answer "nothing":

- **Uncommitted work** — any output from `status --porcelain`. Save it before
  removing anything: `git -C "$d" diff HEAD > /tmp/<branch>.patch`, and say
  where you put it. An untracked file is not in `diff HEAD`; `status` is what
  tells you one exists.
- **Commits ahead of `dev`** — any output from `log dev..HEAD`.

**A branch that was squash-merged still shows commits ahead of `dev`**, because
a squash rewrites the commits into one with a different patch-id. `git cherry`
and `git rebase` both compare patch-ids, so both will tell you the work has not
landed when it has. Do not trust either on a stale branch: check whether **the
content** is on `dev` — `git diff dev -- <the files it touched>`, or read the
lines on `dev` directly. Empty diff, work landed.

Only then:

```sh
git worktree remove .claude/worktrees/<name>
git branch -d <branch>          # -d, never -D: it refuses if the work is unmerged
git worktree prune              # tidies entries whose directory is already gone
```

`git branch -d` refusing is a signal, not an obstacle. It means the branch's
commits are not reachable from anything else, and given the squash caveat above,
it is the last check standing between you and losing work — go and look at
`dev`'s content before reaching for `-D`.

## Testing calls without a second player

Calls are the one feature this loop doesn't otherwise cover — a real one needs a
second connected player. [`docs/testing-voip.md`](testing-voip.md) maps the four
layers that get you most of the way solo, and where each one honestly stops.

## Two dependencies are pinned exactly, and why

Both are exact versions rather than ranges, and the pin is the thing to leave
alone until the reason is gone.

- **`knip` is `6.41.0`** (root `package.json`), for reproducibility. It once ran
  as an unpinned `pnpm dlx knip`, so CI took whatever was newest. A newer knip's
  Playwright plugin loaded `web/playwright.config.ts`, which throws under `CI`
  without `CEF_FLOOR_CHROMIUM`, and `deadcode` went red with no change of ours
  (`ba384ae6`). The plugin is disabled in `knip.jsonc` too.
- **`@playwright/test` is `1.63.0`** (`web/package.json`), because 1.64 calls
  `checkVisibility()` unguarded and Chromium 103, the `cef-floor` projects'
  browser, lacks it (added in 105). Move the pin only once that floor does. The
  CI container tag in `build-test.yml` moves with it.
