#!/bin/sh
#
# SPDX-FileCopyrightText: 2026 quissicutdeus
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# PreToolUse hook for Bash and Write: refuses a lane's red proof in the shared
# main checkout. The judging is in lane-checkout-guard.mjs, which says what is
# refused and why; this wrapper only makes sure the judge cannot fail open.
#
# Claude Code blocks a tool call only on exit 2. Any other non-zero exit -- node
# missing (127), the .mjs missing or throwing (1) -- is a "non-blocking error"
# and the call goes ahead, which is a guard that reads as a pass while it cannot
# run. So every outcome but 0 becomes 2, with the reason on stderr. The settings
# entry adds the last case: if this file itself is missing it refuses rather
# than letting sh's 127 through.

dir=$(dirname "$0")

if ! command -v node >/dev/null 2>&1; then
    printf 'blocked: the lane checkout guard cannot run -- node is not on PATH.\n' >&2
    printf 'it fails closed on purpose. install node, or remove the hook from .claude/settings.json deliberately.\n' >&2
    exit 2
fi

node "$dir/lane-checkout-guard.mjs"
rc=$?
case $rc in
    0 | 2) exit "$rc" ;;
esac
printf 'blocked: the lane checkout guard exited %s instead of judging the call.\n' "$rc" >&2
printf 'it fails closed on purpose -- fix .claude/hooks/lane-checkout-guard.mjs, or remove the hook from .claude/settings.json deliberately.\n' >&2
exit 2
