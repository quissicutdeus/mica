#!/bin/sh

# SPDX-FileCopyrightText: 2026 quissicutdeus
#
# SPDX-License-Identifier: AGPL-3.0-or-later

# Stop a push run that a newer push has superseded, before it builds anything:
#
#   TOKEN=<job token> scripts/superseded.sh
#
# Forgejo queues every run of a concurrency group and drops none, and build-test.yml's push
# runs are deliberately not grouped at all, so two quick pushes to dev both ran the whole
# ~15 minutes. This is the first thing a push run does: when this workflow already has a
# NEWER push run on the same branch (main or dev), this run cancels itself. Cancelling a run
# cancels every job in it, so nothing after this step starts, the deploys included.
#
# It cancels only on certainty. Not a push to main or dev, no newer run, an API error, a
# list that does not read as JSON, a refused cancel, a missing token: each carries on, with
# a ::warning:: when it is doubt (a token nobody gave, Forgejo not answering) rather than
# routing (some other event or branch), because a check that cannot run must not read as a
# pass and must not read as a cancel either. The one failure is a cancel Forgejo accepted
# and did not apply: the run is still going, which is red, not silent.
#
# Environment: TOKEN (the job token; it can list and cancel this repository's runs),
# GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_REF, GITHUB_EVENT_NAME (set
# by the runner). SUPERSEDED_WORKFLOW is this workflow's file (default build-test.yml);
# SUPERSEDED_WAIT is how many seconds to wait for the cancel to land (default 120).

workflow=${SUPERSEDED_WORKFLOW:-build-test.yml}

case "${GITHUB_EVENT_NAME:-}:${GITHUB_REF:-}" in
    push:refs/heads/main | push:refs/heads/dev) ;;
    *)
        echo "Not a push to main or dev: nothing to supersede it."
        exit 0
        ;;
esac
branch=${GITHUB_REF#refs/heads/}

if [ -z "${TOKEN:-}" ] || [ -z "${GITHUB_SERVER_URL:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ] || [ -z "${GITHUB_RUN_ID:-}" ]; then
    echo "::warning::superseded: TOKEN, GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID must all be set, so this run carries on without the check."
    exit 0
fi
for tool in curl node; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "::warning::superseded: $tool is not installed, so this run carries on without the check."
        exit 0
    fi
done

api="$GITHUB_SERVER_URL/api/v1/repos/$GITHUB_REPOSITORY/actions/runs"
said=$(mktemp) || exit 0
trap 'rm -f "$said"' EXIT INT TERM

# forgejo METHOD URL: the token as curl config on stdin, not an argument a process list shows.
forgejo() {
    printf 'header = "Authorization: token %s"\n' "$TOKEN" | curl -sS --fail-with-body -K - -X "$1" "$2"
}

# Newest first. Forgejo ignores a branch filter, so the branch is checked here.
if ! runs=$(forgejo GET "$api?event=push&limit=30" 2>"$said"); then
    why=$(tr '\n' ' ' <"$said")
    echo "::warning::Couldn't ask Forgejo for newer runs, so this one carries on: $runs $why"
    exit 0
fi
# node, not jq: the CI image has node (the whole pipeline runs on it) and no jq. A list that is
# not JSON, or has no workflow_runs array, exits non-zero; no newer run prints nothing.
# shellcheck disable=SC2016 # the JavaScript is meant to reach node unexpanded
if ! newer=$(printf '%s' "$runs" | W=$workflow B=$branch ME=$GITHUB_RUN_ID node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c)).on("end", () => {
        const e = process.env;
        const list = JSON.parse(raw).workflow_runs;
        if (!Array.isArray(list)) throw new Error("no workflow_runs");
        const newer = list.filter(
            (r) => r.workflow_id === e.W && r.prettyref === e.B && r.id > Number(e.ME),
        );
        if (newer.length === 0) return;
        const r = newer.reduce((a, b) => (b.id < a.id ? b : a));
        console.log(`#${r.index_in_repo} (${String(r.commit_sha).slice(0, 7)})`);
    });
' 2>/dev/null); then
    echo "::warning::Forgejo's list of runs didn't read as JSON, so this one carries on."
    exit 0
fi
if [ -z "$newer" ]; then
    echo "No newer push to $branch: this run goes on."
    exit 0
fi

echo "::notice::Superseded by run $newer, a newer push to $branch, which verifies and deploys everything this one would: this run cancels itself."
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "Cancelled: run $newer, a newer push to $branch, supersedes this one." >>"$GITHUB_STEP_SUMMARY"
fi
if ! out=$(forgejo POST "$api/$GITHUB_RUN_ID/cancel" 2>"$said"); then
    why=$(tr '\n' ' ' <"$said")
    echo "::warning::Forgejo refused to cancel this run, so it carries on: $out $why"
    exit 0
fi
# The cancel ends this job; reaching the end of the wait means it did not.
sleep "${SUPERSEDED_WAIT:-120}"
echo "::error::Forgejo said it cancelled this run, but it is still going"
exit 1
