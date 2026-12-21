---
name: lead-protocol
description: >-
  How the lead splits work into lanes, spawns and briefs them, checks what they
  report, integrates, and closes them down. Load before spawning any subagent
  for code in this repo, and again before integrating their commits. The
  lane-side half is `lane-protocol`.
---

# Leading a wave of lanes

Everything here was paid for once. The lane's own half — starting on the right
tree, gating inside its turn, the ten-line report — is `lane-protocol`, which
every code-writing agent type preloads; do not repeat it in a brief.

## The owner's working rules

- **Several tickets may be in flight when their file sets are disjoint**
  (2026-12-21, replacing "one ticket at a time"). Each ticket is still gated and
  committed on its own, by path; two tickets in one file are one lane with two
  commits, as below. Filing tickets in bulk is fine.
- **Gate per ticket by what it touched; run the full suite once per batch**
  (2026-12-21). A ticket commits locally once the AGENTS.md §9 gate for what it
  touched passes — e2e only for `web/`, and then only the specs it touched. One
  full `pnpm verify`, run in a landing worktree in the background so the lanes
  keep working, covers the batch tip before the push; a red gate there is fixed
  forward by the lane that owns the file. A commit in the middle of a batch may
  not pass alone, which is accepted on `dev`; anything moving to `main` gets a
  full `pnpm verify` over its exact tree. **CI does not run e2e on a push to
  `dev`** (nor the demo image build): build-test.yml runs them only on a pull
  request, a push to `main` and a manual run. So the batch's local full e2e is
  the only full e2e a `dev` push gets; skipping it leaves the suite unrun until
  the next PR to `main`, and the owner must be told exactly that. On 2026-12-20
  the lead twice said CI would cover it, and it did not.
- **Use the full team wherever it helps** (2026-12-21). A ticket gets every lane
  whose rules it needs, not only the one that builds it: the `e2e` lane for a
  spec that pins the change, `sdk` for a file under `sdk/`, `review` before
  server code that writes player data, `verify` for the integrated gates. Doing
  a lane's work in the lead's own context, or leaving it undone because one lane
  is already live, is the miss this rule names. It widens a ticket's team, not
  the number of tickets in flight.
- **The team stays in the foreground.** The owner watches the lanes work, so
  every lane is a teammate in its own pane, spawned with no `isolation`. A
  background worktree lane is the exception, taken only for the two cases under
  "Spawn mode decides what can collide", and the owner is told which lane and
  why.
- **`SDK_CONTRACT_VERSION` moves only on the owner's explicit word**
  (2026-11-09). A change that would need a bump is a finding for the owner, not
  a decision for the lead; find a non-breaking shape or hold the change.
- **The lead owns the record.** `README.md`, `CHANGELOG.md`, `docs/`, issue
  status changes and every update to the owner come from the lead. Lanes build
  code and tests, report to the lead only, and report a gap rather than close it
  — a lane that hits a red docs gate leaves it red.

## Split the work before naming anyone

A lane owns a **file set**, not a ticket. List the files each ticket touches;
two tickets in one file are one lane with two commits, never two lanes racing.
The lane count is the parallelism the work actually has, not the ticket count,
and a blocked-then-unblocked chain is sequential work for one lane.

Pick each lane's agent type from the directory its files live in (`CLAUDE.md`
has the list); use `review` and `verify` after the lanes report. **Resume a lane
with `SendMessage`** when follow-up work lands in its files — it keeps its
context, and a fresh `Agent` call starts from nothing.

**A spec under `web/e2e/` is an `e2e` lane's file**, even when a `web` lane
builds the feature it pins. The `e2e` agent carries `--repeat-each=5` and "red
without the fix"; a `web` lane carries neither. Of about 260 spawns to
2026-11-08 not one was `e2e`, so specs were written without either rule.

## Models

Spend follows where a mistake survives the suites, not how much code a lane
writes: a wrong ownership predicate passes every gate, a wrong paragraph in a
doc is caught by reading the code. `assistantConfig.test.ts` holds this table to
each agent's frontmatter, so change both together and say why here.

| Agent         | Model            | Effort | Why                                                         |
| ------------- | ---------------- | ------ | ----------------------------------------------------------- |
| `server`      | opus             | xhigh  | §2.9 is behaviour no suite proves; review keeps finding     |
| `integration` | opus             | xhigh  | a harness that fails open reads as a pass; §2.9 on real SQL |
| `client`      | opus             | high   | nothing can start the game, so nothing checks it after      |
| `web`         | opus             | high   | busiest lane; Web APIs past Chromium 103 go unchecked       |
| `sdk`         | opus             | high   | public surface; breaks add-ons nobody here builds           |
| `review`      | opus             | xhigh  | pure reasoning against the threat model                     |
| `ci`          | opus             | xhigh  | a gate that fails open is found by reasoning, not tests     |
| `e2e`         | sonnet           | high   | the spec itself is the check, and it runs                   |
| `docs`        | sonnet           | medium | accuracy comes from reading the code, not from thinking     |
| `verify`      | claude-haiku-5-5 | medium | mechanical: run, keep exit codes, reconcile counts          |

The lead is the session's own model, set by `/model`, not by a file. The
built-in types inherit it unless the `Agent` call passes `model`: give an
`Explore` search `model: "haiku"`, since it locates and does not judge, and
leave `Plan` and `general-purpose` on the session's model unless the work is
routine.

**Land the contract before fanning out.** Most tickets here are one NUI round
trip — the action in `shared/contracts/`, a `server/` handler, a `web/` call and
its mock, and only for a `clientPrepared` action a `client/` hook — and every
directory lane depends on the contract's shape. Left to whichever lane owns the
handler, the others either wait on it or guess it, and a guessed shape fails
`routes.test.ts` only after integration. So the contract and its mock in
`web/src/nui/mocks/services/<service>.ts` go first: written by the lead or a
single lane, gated (`pnpm typecheck` plus `routes.test.ts`), committed. A
contracted action needs no `shared/routes.ts` row — that is only for a generic
CRUD action a `createCrudStore` reaches (`nui-endpoint` has the table). Only
then do the lanes spawn, each briefed with that sha and the contract as
read-only. A change to it mid-wave stops the wave: the lead amends it and
re-briefs every lane that reads it.

Callsigns come from the roster in `lead.md`: one fixed clone per agent type,
always the same name (owner's rule, 2026-11-09). So only one lane of a type is
live at a time; a second ticket in that directory goes to the live lane. The
exception is the two named helpers, Waxer for `server` and Thire for `sdk`
(2026-12-20): spawn one only beside its lead lane and only when the tickets
split into disjoint file sets, brief both with the other's fence and callsign,
and tell them to settle the boundary between them by `SendMessage` to each
other, never by editing across it. Each still reports to `team-lead`. Never give
a lane the lead's name, which makes the transcript ambiguous about who decided
what.

## Spawn mode decides what can collide

- **No `isolation`** — a teammate: its own pane, but it **shares the session's
  working directory**. Several writing teammates can share the main checkout
  only when every brief names a disjoint file fence, says "prettier your own
  files only, never `pnpm format`", and says "do not commit or run any git
  command that writes; the lead commits".
- **`isolation: "worktree"`** — a background subagent, no pane, its own tree.
  Required when two lanes need the same file, or a lane needs its own
  `pnpm install`.

While any teammate is live in the main checkout, the lead does not move HEAD
there — no `checkout`, `switch`, `merge` or `reset` — and does not `cd`
anywhere. A lane's `commit --amend` once landed on the lead's merge commit
because the shared directory moved under it. Read other trees with `git -C`, and
run web commands with `pnpm --filter ./web` or in a subshell.

A scratch worktree a lane makes for itself gets its own
`pnpm install --frozen-lockfile --offline`, never a symlink to the main
checkout's `node_modules`. On 2026-10-16 a pnpm run in a lane's symlinked
scratch tree rewrote every `.bin` shim in the main checkout to a `NODE_PATH`
inside that tree, which the lane then deleted: `@tsconfig/svelte` stopped
resolving, and `check:fast` refused a push.
`grep -l <tree-name> node_modules/.bin/*` finds it; a reinstall in the main
checkout repairs it.

**A lane that builds for its own measurement builds into its own folder.**
`web/scripts/build-addons.mjs` deletes and rewrites its output folder, and on
2026-11-09 one teammate's run emptied `web/public/addons/` under another's
measurement build mid-copy. Since MICA-471 the default folder is locked, so a
second build there waits its turn, and fails at once while `pnpm dev` holds it.
A lane that needs a build it can trust for minutes runs
`MICA_BUILD_DIR=<its scratchpad>/build pnpm --filter ./web build`, which writes
`<dir>/addons` and `<dir>/web` and touches neither `web/public/addons/` nor
`dist/web`. Playwright's runs still build the default, so they stay with the one
`verify` lane.

## Brief a lane

Every brief opens with the exact tip sha and the spawn mode. A worktree lane
resets onto that sha, since worktrees are cut stale; a teammate in the shared
checkout must never reset there, and stops and reports a mismatch instead —
`lane-protocol` carries both, so name which one this lane is. A teammate's
report opens with `uncommitted:` and its paths rather than a sha. Then:

- the file fence, the sibling lanes' files as off-limits, and "stop and report
  rather than edit outside it";
- `README.md`, `CHANGELOG.md`, `docs/` and Forgejo issues as off-limits;
- the **exact** gate commands: `prettier --check` on its files, one typecheck
  target, `vitest run` on its own test files **and every suite that mocks a
  module it changes**, `pnpm lint:ts`, plus `pnpm lint:web` or `pnpm lint:sdk`
  for those directories. Never `pnpm verify` in a lane;
- the lane's callsign, which `lane-protocol` uses to name its scratchpad logs;
- the lead's address: "report by `SendMessage` to `team-lead`". `Rex` is the
  persona, not an address, and does not resolve; on 2026-10-24 every lane
  briefed to report to `Rex` had its first send bounce and had to retry;
- any e2e spec a lane names in its report goes to the `e2e` lane, or into the
  batch's full run;
- for a lane writing a FiveM export: read `GetInvokingResource()` into a const
  on the first synchronous line, since after an `await` it is null and no stub
  shows it;
- for `review` lanes: never `checkout` or `switch` in the main checkout.

Send the long brief once, then — if the lane idles without starting — a separate
five-line message: what is already committed, the brief is in your inbox, **do
not reply to this**, send exactly one message when done or blocked. A long
message reads as something to answer instead of something to execute.

## A report is a claim

- **A report comes by `SendMessage`, not by idle notice.** The harness truncates
  an idle notice's summary; a review that reported only that way lost the end of
  its findings on 2026-10-07. Every brief inherits the rule from `lane-protocol`
  or the agent's own Report section. If a report still arrives cut off, ask that
  lane for the rest before acting on any of it, and keep the lane alive until it
  has answered. A `Plan`, `Explore` or `general-purpose` lane loads neither, so
  its brief says "report by `SendMessage` to the lead" itself and never asks for
  the result as a final answer; a plan cut off that way on 2026-10-08.
- **Check the tree before believing a notice.** Idle notices arrive late and out
  of order, often describing work already committed, or predating the message
  you just sent.
- **An idle notice is never news, and never goes to the owner** (2026-12-21).
  The harness queues one each time a lane goes idle and delivers it whenever the
  lead next reads its mailbox, sometimes hours later and after the lane was
  stopped. Act only on a lane's `SendMessage` report. The one exception is a
  lane silent well past its expected time: then check the tree and message the
  lane, and report what the tree shows, not the notice.
- **Diff each lane commit for scope.** A lane once ran a spelling pass "per your
  mid-task correction" that nobody sent; another reported a commit holding
  eleven files it never staged.
- **Check every coverage claim with a grep.** "No e2e spec covers this" was
  wrong twice; "one `$derived` file" was 81.
- Check every action tag a lane adds exists (`git ls-remote`) before merging;
  all its gates passing proves the gates, not the tags.
- Verify the load-bearing claim of a finding before relaying it to the owner.

## Integrate

- **One Playwright run at a time.** Two runners collide on port 4173 and
  `web/dist`. The `e2e` lane runs a ticket's own specs; the batch's `verify`
  lane runs the whole suite; never both at once, so the lead sequences them.
- **The owner's `pnpm dev` holds the add-ons build lock**, so no Playwright run
  can build while it is up. When the lead has started it for the owner, the lead
  stops it (by its task id) before any Playwright run, tells the owner the dev
  URL is down, and restarts it the moment the run is done. A lane never stops
  it; it asks the lead.
- With lanes that build on each other, `git cherry-pick -n` in order, then prove
  each file equals its lane tip with `git diff --quiet <tip> -- <file>`.
- **Run a full `pnpm verify` over the exact tree a batch is pushed from.**
  `pre-push` runs `check:fast`, which does not lint, and pushing on lane gates
  alone turned CI red twice. Commit each ticket by path on its own §9 gate, then
  verify the batch tip in a landing worktree (below) before the push.
- A background gate writes its rc to a file and you read the file; the task
  notice reports the wrapper's exit, not the gate's. After a partial failure
  rerun only the gate that failed.
- Watch a push's CI with `scripts/watch-ci.sh <full-sha>`, started with
  `run_in_background`. It asks the home Forgejo, where CI runs since 2026-11-23,
  waits for runs that register late, and exits non-zero unless every run
  succeeded. It refuses a short sha: a lookup by commit matches nothing on one,
  so a watcher finds no run, exits at once and reads as a pass; two did that on
  2026-10-08.
- **Start a long gate with the Bash tool's `run_in_background`, never a bare `&`
  or `( … ) &` inside a foreground call.** The lead acts only when something
  wakes it, and an untracked job sends no notice when it ends. On 2026-10-07 a
  verify finished green at 19:01 and nothing woke the lead until the owner asked
  why it had stalled, at 23:25. Before ending a turn with no lane still working,
  check that something tracked will wake you.
- **Send a `review` lane before committing server code that writes player
  data**, and again after any rewrite of a delete path. Each review round on
  such code has found a real must-fix after every suite was green. **Send one
  before committing any change to `@mica/sdk`'s public surface** too — a new
  export, a new method on a returned store, a widened type: add-ons nobody here
  builds compile against it, so a mistake shipped there cannot be taken back.
- `ci` runs on opus since 2026-12-20. On sonnet it shipped a CI script that
  needed `jq`, which the runner image lacks; the step only warned, so it read as
  a pass, and its tests passed here because this machine has `jq`. A CI change
  is proven on the runner image's tools, not the host's.
- Splitting entangled work into commits: back up the whole diff and untracked
  files, stage one commit, `git stash push --keep-index --include-untracked`,
  gate that exact tree, commit, `git stash pop --index`, then diff the restored
  tree against the backup.
- **Land from a worktree so the lanes never stop.** Copy the ready tickets'
  files into a detached worktree at the dev tip, run `pnpm verify` there in the
  background, then `cmp` each file against the main checkout before committing
  by path, and prove `git diff --quiet "$(git -C <wt> write-tree)" HEAD`
  afterwards. Lanes on other files keep editing throughout; one on a file in the
  batch holds its next ticket until the commit lands. Used for six batches on
  2026-10-15.
- **Landing from a worktree, three traps met on 2026-10-19.** The shell is zsh
  and does not word-split an unquoted `$FILES`: `for f in $FILES; do cp …` ran
  once with the whole list as one path, `cp` failed, and two worktrees verified
  a clean tree and reported rc 0. Iterate a list file with
  `while read -r f; do …; done < list.txt`, and prove the copy with
  `git -C "$W" status --short | wc -l` before starting the gate. A file a lane
  edits after the snapshot is committed from the verified copy, not the working
  one:
  `b=$(git hash-object -w "$W/$f"); git update-index --cacheinfo "100644,$b,$f"`
  stages the blob without touching the working file, so the lane's later edit
  survives as its own change; lint-staged then reports "hiding unstaged
  changes", which is fine, but check the file afterwards.
  `pkill -f 'worktrees/land-c'` killed the shell that ran it, because the
  pattern matched its own command line; write the pattern so it cannot match
  itself (`'land-[c]/node_modules'`).
- **Commit in the landing worktree, not the shared checkout.** On 2026-10-22,
  with ten lanes and about 200 dirty files in the main checkout, lint-staged's
  pre-commit run put `web/e2e/a11y.spec.ts`, which nothing had staged, into the
  first commit twice; the index held exactly the intended paths before
  `git commit` both times. Committing each ticket by path inside the verified
  worktree, then `git reset -q <tip>` (mixed) in the main checkout, landed 24
  commits clean: dev moves and no working file changes, since the tree equals
  them. It is the one HEAD move allowed with teammates live, and only because no
  lane commits. After each commit, compare `git show --name-only HEAD` with the
  intended list; the index before it is not enough.
- **A batch that lands from one verify needs no per-ticket holds.** "Do not edit
  a reported path until `landed`" left most lanes blocked on each other for an
  hour on 2026-10-22. When the whole batch is verified and landed together, let
  lanes keep editing reported files, snapshot once they are all idle, and give a
  file two tickets share to the later commit, saying so in its body.
- **Lanes run no git command that writes in a shared checkout**: no `add`, `rm`,
  `restore --staged`, `stash`, `update-index`. They delete with plain `rm` and
  report it. Two lanes staged a deletion into the shared index on 2026-10-22.
  The brief says it, and so does a message when a wave starts.
- **`pre-push` judges the uncommitted tree, not what is pushed.** `check:fast`
  selects suites from the working diff, so a lane's half-finished file (a
  migration with no CHANGELOG entry yet) refuses a push of verified commits. So
  push from the landing worktree, where the tree is the verified one and clean:
  `git push origin HEAD:refs/heads/dev`, in a Bash call of its own, leaving the
  `To` line in the output. The bash guard once refused this as a force-push;
  since 2026-12-20 it is a plain fast-forward and goes through, and it was the
  route for five pushes that day.
- **`scripts/deploy/` runs on hoth as the fivem account.** The deploy and the
  smoke scripts install themselves from the checkout on a deploy, so a change
  there is live on the box after the next dev deploy, with no review on the way.
  Weigh that before letting a lane edit one.
- **A lane's denied permission is not the lead's to use.** When the auto-mode
  classifier refuses a lane's edit, do not make the edit yourself: surface it to
  the owner, who approves or does it.

## Close it down

- **Stop a `review` lane (`TaskStop`) as soon as its findings are fixed or
  rejected.** An idle reviewer holds its pane all session.
- **Keep a writing lane, and its worktree, until its ticket lands.** A stopped
  teammate cannot be resumed by `SendMessage`, and a lane whose worktree was
  removed cannot continue; fixes found in review then fall to the lead.
- **Stop a writing lane as soon as its last ticket is committed**, not at the
  end of the wave. A live idle lane keeps adding idle notices to the queue.
- Run `ListAgents` before telling the owner a wave is done.
- Remove a lane worktree, then delete both its ticket branch and the
  `worktree-agent-*` branch, which survives the worktree.
- Keep a `git push` in a Bash call of its own — the bash guard can refuse a
  whole call for one part of it — and move a ticket only after the push's output
  confirms it.

## If the lead's session dies

A dead lead is respawned blank by the next idle notice. Grep the project's
transcripts for a lane's callsign to find the old session — names recur across
sessions, so take the newest transcript that spawned it — read its `Agent`
spawns for the roster and briefs and its turns for lane reports, then land from
what is on disk.
