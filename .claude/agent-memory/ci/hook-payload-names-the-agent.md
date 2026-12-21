---
name: hook-payload-names-the-agent
description:
  How a PreToolUse hook tells the lead from a lane, how to log a real payload,
  and why a headless probe of a hook can be stopped by permissions first
metadata:
  type: reference
---

# A hook payload names the agent

Logged from the real harness (Claude Code 2.1.353) on 2026-12-21:

- Main session: `agent_type: "lead"` (from `"agent"` in
  `.claude/settings.json`), no `agent_id`.
- Teammate: its own `agent_type` (`ci`), **no** `agent_id`, and the lead's
  `session_id`.
- Subagent: both `agent_type` and `agent_id`.

`.claude/hooks/lane-checkout-guard.mjs` keys on exactly that.

**Logging a payload:** a `hooks` block added to `.claude/settings.local.json` is
picked up on the very next tool call, with no restart. Copy the file out first
and restore it byte for byte.

**Probing the lead side:**
`claude -p --model haiku --allowedTools '<exact Bash rule>' -- '<prompt>'` from
the repo root is a real lead session. A command that writes in the repo, or
names a path outside it, stops at a permission prompt _after_ the hooks have
passed, so the probe shows nothing about the hook. Auto mode refuses
`--permission-mode bypassPermissions`. Use a no-op of the guarded shape inside
the repo instead, such as `cp no-such-file AGENTS.md.orig`.

**Why:** the first two lead probes on 2026-12-21 ended at that prompt, and the
bypass was refused. **How to apply:** follow the steps above whenever a hook has
to be proven from a real session.
