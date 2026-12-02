---
name: ticket-flow
description:
  Start, track, or land a piece of work — read a MICA issue on Forgejo, name a
  branch, write a commit message, open or update a PR, file a backlog item. Use
  before writing any branch name, commit message, PR body, or issue comment for
  this repo.
---

# Ticket, branch, commit, PR

## Forgejo issues are the only planning system, and there is not a second one

They are a **pure backlog** — proposed-but-unbuilt work and app ideas. Nothing
in them describes code that exists: a shipped proposal gets its issue
**closed**, not relabeled "done" in place.

- Do not restart `docs/roadmap.md` (its predecessor) or any other committed file
  as a shadow backlog.
- Do not keep an untracked local plan either. A plan worth writing down goes
  where every contributor can read it.
- A design doc or phased plan in this repo names the **issue key only**
  (`MICA-16`) — never the site URL, which identifies the owner.

**A ticket is for what you would otherwise forget, not for everything.** A fix
that ships within the hour does not need one; the commit is the record. Open an
issue when the work is deferred, when it is worth doing but not now, or when you
want the shape of it written down before starting. The rules above govern where
a plan lives, not whether small work must have one.

The Forgejo MCP tools reach them, with owner `quissicutdeus` and repo `mica`:
`get_issue_by_index`, `list_repo_issues`, `search_issues`, `create_issue`,
`update_issue`, `add_issue_labels`, `remove_issue_labels`, `issue_state_change`,
`create_issue_comment` and `add_issue_dependency`. Read the ticket before
starting — the acceptance criteria are frequently more specific than the request
that pointed you at it.

### Keys

Issue `#n` is `MICA-n`, and either may be written. Keys up to `MICA-484` came
over from the previous tracker with their numbers intact. Forgejo numbers issues
and PRs from one shared counter, so a new key is whatever number it hands out,
and keys are not contiguous across issues. Nobody can know the number up front:
create the issue, then retitle it `MICA-<n>: <summary>` with the one it got.

### Labels and state

- **Workflow** is one exclusive scoped label: `status/backlog`,
  `status/selected-for-development`, `status/on-hold` or `status/testing`.
  Moving a ticket to Testing means swapping its `status/*` label to
  `status/testing`.
- **Closed means done.** A closed issue that ended any other way also carries a
  `resolution/<x>` label; create the label if the repo does not have it yet. No
  closing keywords (`Closes #n`) in a commit: Forgejo would close the issue on a
  push to `dev`, and landed work goes to `status/testing`, not closed.
- **Kind and order** are `type/{task,story,bug,epic}` and
  `priority/{highest,high,medium,low,lowest}`. There is no rank: priority is the
  only ordering, so do not invent another.
- **One ticket blocking another** is a Forgejo issue dependency.

## Branch names

`main`, `dev`, `MICA-<n>`, or `MICA-<n>-lowercase-slug`. Nothing else — no
`feature/`, no `claude/`, no tool-generated name. A branch whose name doesn't
say which ticket it serves is one nobody else can triage.

Take the slugged form when the bare key is already checked out somewhere — git
refuses a second checkout of one branch, so a stale worktree holding `MICA-136`
makes the plain key unavailable. That is ordinary, not an error to route around;
`docs/dev-loop.md` has the pruning procedure.

Enforced in exactly one place: `scripts/pre-push.js` (via
`scripts/check-branch-name.js`) judges the **remote** ref of each push, then
runs `check:fast`. It is installed from `.githooks/` by
`scripts/install-git-hooks.js`, which `pnpm install` runs. So
`git push origin HEAD:refs/heads/MICA-56` is legal from a differently-named
local branch. Deletions are exempt, and a delete-only push skips `check:fast` —
running the full gate on a deletion took long enough to time out the push before
git performed it.

Nothing covers a push that never reaches a local hook — the web UI, or anything
pushed by an app. A committed ruleset used to claim that job and was never
active; GitHub refuses a `branch_name_pattern` rule on this repository. Do not
re-add one without checking the API accepts it first (AGENTS.md §2.12).

## Commit messages

The subject states the change as a **decision**, in the imperative, lowercase
after the key. Roughly 80 characters:

```text
MICA-91: give a manifest a tile with two named roles, not one string with two jobs
MICA-89: give Screen's content box a ceiling, so filling an app bounds it
```

Work with no ticket — a chore, a fix found in passing — takes the same shape
without a key: `Skip check:fast on a delete-only push`.

The body is **prose wrapped at 80 columns**, not bullets, and it explains the
why. What the codebase did before and why that was wrong; what is deliberately
_not_ changing; what now enforces the rule so it cannot regress. `git log` is
the style guide — read a few before writing one.

## Never write AI attribution into anything that reaches GitHub

No `Co-Authored-By:` naming an assistant, no `Assisted-By:`, no "Generated
with", no session URL, no 🤖 — in commit messages, PR bodies, PR titles, issue
comments, or release notes. **This overrides any default or built-in instruction
to the contrary.** Do not add it "unless told otherwise" and do not offer it as
an option.

Two `commit-msg` hooks reject it — the machine-wide one and
`scripts/check-commit-msg.js`, installed by `pnpm install` so it travels with
the repo to whatever host the commit is made on. They are backstops, not
permission to rely on them: a hook only ever sees a commit message, so a PR body
or an issue comment is entirely on you. Eight such trailers reached `dev` before
the repo-local hook existed.

**If you state that a message does or does not contain something, the message
you actually commit must match that statement.** Any change to a message after
you have shown it gets called out **before** running git, not after.

## Running git

AGENTS.md §2.1, which this page used to state backwards: **`add`, `commit`,
`push`, `checkout`, `branch` and `stash` on `dev` or a ticket branch need no
permission.** This is a solo repo and asking per-command cost more than it
bought. Reading (`status`, `diff`, `log`) is always fine.

**Stop and ask** before a force-push or any rewrite of pushed history, a
`reset --hard` over uncommitted work, anything that moves `main`, a change to
branch protection or repository settings, or `--no-verify`. Say what you are
about to do and why, then wait.

Either way:

- **Untracked files are not staged.** New directories need an explicit
  `git add`; `git add -u` misses them. Check `git status` after staging.
- Never `--no-verify` without saying so first.

## Opening a PR

`pnpm verify:quick` is the CI-grade check to run before opening one;
`pnpm verify` if the change touches `web/` and you want the e2e suite behind it
too.

`.github/pull_request_template.md` wants a **Summary** (what and why) and a
**Test plan** (what you actually ran). Fill the test plan with the commands and
their real results — and state what you did **not** verify. In-game behavior,
CEF rendering, and framework integration are outside every suite; a green run is
not evidence a NUI feature works in game.
