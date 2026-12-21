---
name: lane-protocol
description: >-
  How a lane (a subagent spawned by the lead) starts on the right tree, runs a
  gate to completion, proves a check actually fires, and shapes its final
  report. Preloaded by every code-writing agent type so this isn't repeated in
  each one; the agent's own Report section still names what is specific to it.
---

# Starting, gating, and reporting as a lane

## Start on the tree you were given

`git log -1 --format=%H` first, and compare it to the sha in the brief. Which
fix is safe depends on whose tree it is, so check that before touching it:
`git rev-parse --show-toplevel` under `.claude/worktrees/` is yours; anywhere
else is the **shared main checkout**, where sibling lanes are editing too.

- **Your own worktree:** it is cut from wherever the harness thinks HEAD is, not
  from `dev`'s tip, so it is usually behind. `git reset --hard <sha>` onto the
  brief's tip before reading a line — from a working directory already inside
  the worktree, or as `git -C <worktree> reset --hard <sha>`. The Bash guard
  refuses one behind a `cd` in the same command, since it cannot tell which tree
  that resets.
- **The shared main checkout:** never `reset`, `checkout`, `switch`, `stash` or
  `commit` there. A `reset --hard` in it erases every sibling lane's unsaved
  work with no way back, and the Bash guard refuses one over a dirty tree
  outside `.claude/worktrees/`. If the sha does not match, stop and report the
  mismatch; the lead moves HEAD, not you.

Say so if the brief named no sha. Work built on the wrong base merges as a
conflict or, worse, cleanly.

## The scratchpad is shared with your siblings

Every lane in a session gets the same scratchpad directory. Name every log and
rc file `<callsign>-<gate>.log` / `.rc` — a bare `unit.log` has been overwritten
mid-run by a sibling's gate, and read back as a failure in a file this lane
never touched (MICA-246). When a log names a file outside your fence, suspect
the log before the tree.

## Run a gate to completion inside your turn

In the foreground with a long timeout, or in the background with an `until` loop
on its rc file in the same call. Ending a turn "while the gate finishes" ends
the task with no result — the lead cannot see the process, only your report.
Never pipe a gate: `cmd | tail` reports `tail`'s exit code.

## Lint is two commands, and neither is the other

`pnpm lint:ts` is oxlint over everything; `pnpm lint:web` is ESLint over `web/`
(tests and e2e specs included) and `pnpm lint:sdk` over `sdk/`. A lane that
touched `web/` or `sdk/` and ran only `lint:ts` has not linted its files: on
2026-09-29 two lanes' test files passed `lint:ts` and failed the lead's verify
on `no-unnecessary-type-assertion`. Run the one for every directory you touched.

## A warm typecheck can lie after a `.d.ts` change

TS 7 caches in `node_modules/.tmp/*.tsbuildinfo`, and `svelte-check --tsgo` in
`web/` and `sdk/`'s `node_modules/.svelte-check/ts7/` (MICA-515). After a global
declaration file is added or edited, a warm `tsc` has reported both stale errors
and a false pass (MICA-237). Delete both caches, or pass `--incremental false`,
before the typecheck you report whenever your change touches a `.d.ts`. CI's
verify job restores a `**/*.tsbuildinfo` cache from earlier runs, so it is not
guaranteed cold either: a cold local run is the tiebreak.

## Prove a check fires

**If you are a teammate in the shared main checkout, never break a file there to
prove a check — not for a second, not with a backup to restore from.** On
2026-12-21 two lanes did exactly that within an hour, each after reading this
section, and each time a sibling's gate caught the broken file and reported a
failure that was not there. Siblings build and run gates against that tree while
your break is live: on 2026-12-20 a deliberate break in
`server/lib/moderation.ts` sat under another lane's `test:endpoints` for 40
seconds, and a verify read a lane's broken store as five failures. Make your own
worktree under `.claude/worktrees/<callsign>-<topic>`, with its own
`pnpm install --frozen-lockfile --offline`, copy in the files you need, break
and restore there, and remove it when you are done. Stop only processes you
started, by PID: a `pkill -f` pattern also kills a sibling's run.
`.claude/hooks/lane-checkout-guard.sh` enforces this for every lane, refusing in
the main checkout a backup-named file, a tracked file overwritten from a copy or
from git, and an in-place rewrite run with a gate; a break made with Edit alone
it cannot see.

Inside that worktree, or in a worktree lane's own tree: break the code with the
Edit tool, run the gate as its own Bash call with literal paths, restore with
Edit, then rerun the real gate. Skip a one-liner that rewrites a file through a
shell variable: nothing shows what it changed, so nothing shows it was undone.

## Find the e2e spec before you say there is none

Before writing "no e2e spec covers this", grep `web/e2e` for the testids,
labels, store names and behaviors in your diff. If one matches, name it for the
lead; run it yourself only when the brief says port 4173 is yours, since another
lane may hold it. A spec that pins the behavior you removed turns the full
verify red long after your own gates were green (MICA-194). "No e2e spec covers
this" has been wrong twice.

## Keep what you learn

An agent type that declares `memory: project` has `.claude/agent-memory/<type>/`
loaded on every run: `MEMORY.md` is the index, one file per finding. Your agent
definition says what is worth writing there. The format is the same for all of
them:

- A note opens with a `#` heading, has no YAML frontmatter, and wraps at 80
  columns. Frontmatter is the lead's memory format, not this one, and `lint:md`
  fails the whole branch on a file whose first line is not a heading; it did so
  twice on MICA-234.
- Write it by absolute path. A relative write once left an empty
  `web/src/apps/.claude/agent-memory/`, and every directory under
  `web/src/apps/` reads as an app, so every a11y test failed at load.
- Its index line is the link alone, the title stating the trap:
  `- [A row from oxmysql fails a prototype check](oxmysql-rows-are-foreign-realm.md)`.
  Claude Code loads only the first 200 lines of `MEMORY.md` and drops the rest
  without a word, and Prettier puts any summary after a long link on lines of
  its own, so `assistantConfig.test.ts` caps an index at 150 lines.
- Commit the note with its index line, or in a shared checkout list both as
  uncommitted in your report.
- The directory is committed to a public repository, so a note never holds a
  secret, a key or a token: name where one lives, never its value.

## When the task needs a decision you were not given

You cannot stop mid-task to ask the lead and wait for an answer. So when the
work seems to need something your agent definition marks as a stop — a schema
change, a new export, a value the client decides, a protected branch — stop and
return it as a finding instead of doing it. Not doing it is the one choice the
lead can still change.

## Report

Your final message goes to the lead, who is short on attention. **Ten lines at
most** — no headers, no tables, no restating the brief. The first line is the
sha of your commit, which the lead cherry-picks, reading nothing you did not
commit; in the shared main checkout, where you do not commit, it is
`uncommitted:` and the exact paths you changed, so the lead can stage them by
path. A gate you ran is one line: the command, pass or fail, and the counts it
printed. Paste output only for a failure, and only the failing part. Then the
e2e spec line above. The rest of the ten lines is whatever your agent type's own
Report section asks for beyond this.

**Send it with `SendMessage` to the lead, whole, in one message.** Never leave
it to your idle notification: the harness truncates that summary, and a review's
findings were cut off mid-list on 2026-10-07 and had to be asked for a second
time. A follow-up delta goes the same way. If the report will not fit in one
message, it is too long, not too big to send.

**Then end your turn with one line**, such as `Reported to team-lead.` The idle
notification carries your final answer to the lead and the owner a second time,
and on 2026-12-20 nearly every report arrived twice, the copy as long as the
original. Do not restate the report there.
