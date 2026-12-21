#!/bin/sh

# SPDX-FileCopyrightText: 2026 quissicutdeus
#
# SPDX-License-Identifier: AGPL-3.0-or-later

# Watch every Forgejo Actions run for one pushed commit until they have all finished, and
# exit non-zero unless every one of them concluded in success:
#
#   scripts/watch-ci.sh [-R owner/name] <full-40-char-sha> [out-file]
#
# mica lives on the home Forgejo (git.quissicutdeus.com) since 2026-11-23; GitHub keeps a
# copy that Forgejo pushes to and that runs no Actions, so this asks Forgejo's API.
#
# This is a local tool, run on the owner's machines, which have jq. The CI image has no jq
# (scripts/superseded.sh uses node for that reason): do not copy this into a workflow.
#
# Runs register late (a push starts several workflows, and a slow trigger can add one), so
# this keeps polling until everything seen has finished AND nothing new has appeared for a
# quiet period. One line per run is printed (and written to out-file, if given):
#
#   <workflow>  <status>  <conclusion>  <run id>  [superseded]
#
# A workflow can run more than once on a sha (a re-run, a later dispatch). Per workflow name
# the NEWEST run (highest run id) decides the verdict; an older run of the same name is still
# printed, marked `superseded` in a fifth column, but no longer counts. It is never dropped:
# a hidden failure reads as a pass. A failing newest run fails, and a newest run still going
# keeps the watch pending.
#
# A newer push to main or dev makes the older build-test.yml run cancel itself
# (scripts/superseded.sh, the `supersede` job). That cancel is not a failure, but this
# commit's code was then never verified by its own run, so it is not a pass either: the
# watch prints `superseded by run #N (<sha>)` and FOLLOWS that newer commit, watching it the
# same way, and its verdict becomes this one. Exiting 0 on the note alone would call a commit
# green whose code no run had finished checking. A cancel counts as superseded only when it
# can be shown: the run's Supersede check job logged the "Superseded by run #N" notice, or,
# when that log cannot be read, a newer push run of the workflow exists on the same branch.
# A cancel by hand (the log is readable and has no notice), or one that cannot be attributed
# (no log, no newer run), stays a failure.
#
# Exit status: 0 every run succeeded (a `skipped` run is reported but allowed); 1 a run
# failed or was cancelled, no run ever registered, or the watch ran out of time; 2 bad
# usage, or Forgejo could not be asked. It never reads silence as a pass: a short sha is
# refused rather than watched for nothing.
#
# The token is FORGEJO_TOKEN, else the file ~/.config/forgejo/token (read access to the
# repo is enough). The server is FORGEJO_URL (default https://git.quissicutdeus.com). The
# repo is `-R`, else origin's owner/name. Tuning, for tests: WATCH_CI_INTERVAL (seconds
# between polls, default 20), WATCH_CI_QUIET (quiet polls needed, default 6),
# WATCH_CI_POLLS (poll budget, default 180), WATCH_CI_ERRORS (consecutive API failures
# tolerated, default 5). WATCH_CI_DEPTH counts superseding commits already followed; it is
# set by the script itself, and a chain longer than 10 fails rather than following on.

interval=${WATCH_CI_INTERVAL:-20}
quiet_needed=${WATCH_CI_QUIET:-6}
max_polls=${WATCH_CI_POLLS:-180}
max_errors=${WATCH_CI_ERRORS:-5}
depth=${WATCH_CI_DEPTH:-0}
server=${FORGEJO_URL:-https://git.quissicutdeus.com}
# The workflow whose push runs cancel themselves when superseded, and the job that does it.
supersede_workflow=build-test.yml
supersede_job='Supersede check'

repo=
if [ "${1:-}" = "-R" ]; then
    repo=${2:-}
    [ -n "$repo" ] || {
        echo "watch-ci: -R needs owner/name" >&2
        exit 2
    }
    shift 2
fi

sha=${1:-}
out=${2:-}

case $sha in
    '' | *[!0-9a-f]*)
        echo "usage: watch-ci.sh [-R owner/name] <full-40-char-sha> [out-file]" >&2
        echo "watch-ci: '$sha' is not a lowercase 40-hex sha" >&2
        exit 2
        ;;
esac
if [ "${#sha}" -ne 40 ]; then
    echo "watch-ci: '$sha' is ${#sha} characters; a full 40-character sha is required." >&2
    echo "watch-ci: Forgejo matches head_sha on the full sha only, so a short one would watch nothing." >&2
    exit 2
fi

for tool in curl jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "watch-ci: $tool is not installed" >&2
        exit 2
    }
done

token=${FORGEJO_TOKEN:-}
if [ -z "$token" ] && [ -r "$HOME/.config/forgejo/token" ]; then
    token=$(cat "$HOME/.config/forgejo/token")
fi
[ -n "$token" ] || {
    echo "watch-ci: no token: set FORGEJO_TOKEN or write ~/.config/forgejo/token" >&2
    exit 2
}

if [ -z "$repo" ]; then
    # origin's owner/name, from either git@host:owner/name.git or https://host/owner/name.git.
    repo=$(git remote get-url origin 2>/dev/null | sed -E 's#^[^:]+://[^/]+/##; s#^[^@]+@[^:]+:##; s#\.git$##') || repo=
    case $repo in
        */*) ;;
        *)
            echo "watch-ci: could not work out the repo from origin; pass -R owner/name" >&2
            exit 2
            ;;
    esac
fi

tab=$(printf '\t')
seen=' '
quiet=0
errors=0
poll=0
runs=''

# api PATH: one GET against this repo. A failed request fails here, before any jq, so an
# error is never read as an empty answer.
api() {
    curl -fsS -H "Authorization: token $token" "$server/api/v1/repos/$repo/$1" </dev/null
}

# One line per run of this commit: id, status, conclusion, workflow, event, branch. Forgejo
# reports a single status per run; a finished one (success, failure, cancelled, skipped) is
# `completed` with that as its conclusion, anything else is still going.
list_runs() {
    body=$(api "actions/runs?head_sha=$sha&limit=50") || return 1
    printf '%s' "$body" | jq -r '.workflow_runs[]
            | (if (.status | IN("success", "failure", "cancelled", "skipped")) then "completed" else .status end) as $s
            | [.id, $s, (if $s == "completed" then .status else "none" end), .workflow_id, .event, .prettyref]
            | map(tostring) | join("\t")'
}

while [ "$poll" -lt "$max_polls" ]; do
    poll=$((poll + 1))
    if ! runs=$(list_runs); then
        errors=$((errors + 1))
        echo "watch-ci: asking Forgejo failed ($errors/$max_errors)" >&2
        if [ "$errors" -ge "$max_errors" ]; then
            echo "watch-ci: giving up; this is NOT a pass, the runs were never read" >&2
            exit 2
        fi
        sleep "$interval"
        continue
    fi
    errors=0

    new=0
    pending=0
    while IFS="$tab" read -r id status _ _ _ _; do
        [ -n "$id" ] || continue
        case $seen in
            *" $id "*) ;;
            *)
                seen="$seen$id "
                new=1
                ;;
        esac
        [ "$status" = completed ] || pending=1
    done <<EOF
$runs
EOF

    if [ "$new" = 1 ] || [ "$pending" = 1 ]; then
        quiet=0
    elif [ "$seen" != ' ' ]; then
        quiet=$((quiet + 1))
        [ "$quiet" -ge "$quiet_needed" ] && break
    fi
    sleep "$interval"
done

if [ "$seen" = ' ' ]; then
    echo "watch-ci: NO RUNS registered for $sha in $repo after $poll polls" >&2
    [ -z "$out" ] || echo "NO RUNS registered for $sha" >"$out"
    exit 1
fi

# The verdict comes from the conclusions of the last read, never from a watcher's status.
report=$(printf '%s\n' "$runs" | awk -F '\t' -v OFS='\t' '
    $1 != "" { n++; id[n] = $1; st[n] = $2; co[n] = $3; wf[n] = $4
        if (!($4 in top) || $1 + 0 > top[$4] + 0) top[$4] = $1 }
    END { for (i = 1; i <= n; i++)
        print wf[i], st[i], co[i], id[i], (id[i] + 0 < top[wf[i]] + 0 ? "superseded" : "") }')

# attribute ID: succeed, setting follow_sha and follow_label, only when run ID's cancel can
# be shown to be the supersede check's; otherwise fail with the reason in `why`.
attribute() {
    cid=$1
    row=$(printf '%s\n' "$runs" | awk -F '\t' -v id="$cid" '$1 == id')
    cevent=$(printf '%s\n' "$row" | cut -f5)
    cbranch=$(printf '%s\n' "$row" | cut -f6)
    if [ "$cevent" != push ]; then
        why="it was a $cevent run, and only a push run supersedes itself"
        return 1
    fi
    case $cbranch in
        main | dev) ;;
        *)
            why="it ran on $cbranch, and only a push to main or dev supersedes itself"
            return 1
            ;;
    esac
    if ! body=$(api 'actions/runs?event=push&limit=50') ||
        ! pushes=$(printf '%s' "$body" | jq -r '.workflow_runs[]
            | [.id, .index_in_repo, .commit_sha, .prettyref, .workflow_id] | map(tostring) | join("\t")'); then
        why="Forgejo's list of push runs could not be read"
        return 1
    fi

    # Only a request that fails counts as a log that cannot be read. A job list that reads and
    # has no Supersede check job is a run that predates the check (or never reached it), so
    # nothing in it cancelled itself: runs cancelled by hand before 6a6a2edb look like that.
    log_read=0
    if jobs=$(api "actions/runs/$cid/jobs") &&
        job=$(printf '%s' "$jobs" | jq -r --arg n "$supersede_job" \
            '[.[] | select(.name == $n)][0] // empty | [.id, .status] | map(tostring) | join("\t")'); then
        if [ -z "$job" ]; then
            why="it has no $supersede_job job, so it did not cancel itself"
            return 1
        fi
        log=$(api "actions/jobs/${job%%"$tab"*}/logs") && log_read=1
    fi

    match=
    if [ "$log_read" = 1 ]; then
        jstatus=${job#*"$tab"}
        # superseded.sh cancels its own run from inside the job, so the job ends cancelled.
        case $jstatus in
            cancelled | success) ;;
            *)
                why="its $supersede_job job ended $jstatus"
                return 1
                ;;
        esac
        notice=$(printf '%s\n' "$log" |
            sed -n 's/^[^ ]* ::notice::Superseded by run #\([0-9][0-9]*\) (\([0-9a-f][0-9a-f]*\)).*/\1 \2/p' | head -n 1)
        if [ -z "$notice" ]; then
            why="its $supersede_job log has no \"Superseded by run\" notice, so something else cancelled it"
            return 1
        fi
        index=${notice% *}
        short=${notice#* }
        match=$(printf '%s\n' "$pushes" | awk -F '\t' -v ix="$index" -v wf="$supersede_workflow" -v br="$cbranch" \
            '$2 == ix && $5 == wf && $4 == br')
        case $match in
            '')
                why="its log names run #$index, which is not a push run of $supersede_workflow on $cbranch"
                return 1
                ;;
            *"$tab$short"*) ;;
            *)
                why="its log names run #$index ($short), whose commit does not match"
                return 1
                ;;
        esac
        how="logged by its $supersede_job job"
    else
        # No log to read: the newer push run superseded.sh would have found, the oldest one
        # after this run on the same branch, or nothing.
        match=$(printf '%s\n' "$pushes" | awk -F '\t' -v id="$cid" -v wf="$supersede_workflow" -v br="$cbranch" \
            '$5 == wf && $4 == br && $1 + 0 > id + 0' | sort -n | head -n 1)
        if [ -z "$match" ]; then
            why="its $supersede_job log could not be read and no newer push run to $cbranch exists"
            return 1
        fi
        how="its $supersede_job log could not be read; a newer push run to $cbranch exists"
    fi

    mid=$(printf '%s\n' "$match" | cut -f1)
    index=$(printf '%s\n' "$match" | cut -f2)
    follow_sha=$(printf '%s\n' "$match" | cut -f3)
    if [ "$mid" -le "$cid" ]; then
        why="run #$index is not newer than the cancelled run"
        return 1
    fi
    if [ "$follow_sha" = "$sha" ]; then
        why="run #$index is on this same commit, so following it would watch this one again"
        return 1
    fi
    follow_label="superseded by run #$index ($follow_sha), $how"
}

verdict=0
if [ "$quiet" -lt "$quiet_needed" ]; then
    echo "watch-ci: ran out of polls ($max_polls) before the runs settled" >&2
    verdict=1
fi
cancelled=
while IFS="$tab" read -r workflow status conclusion id superseded; do
    [ -n "$status" ] || continue
    [ "$superseded" != superseded ] || continue
    if [ "$status" != completed ]; then
        echo "watch-ci: a run is still $status" >&2
        verdict=1
    elif [ "$conclusion" = cancelled ] && [ "$workflow" = "$supersede_workflow" ]; then
        cancelled=$id
    elif [ "$conclusion" != success ] && [ "$conclusion" != skipped ]; then
        verdict=1
    fi
done <<EOF
$report
EOF

follow_sha=
if [ -n "$cancelled" ]; then
    why=
    if ! attribute "$cancelled"; then
        echo "watch-ci: run $cancelled was cancelled and is NOT shown to be superseded: $why" >&2
        verdict=1
        follow_sha=
    elif [ "$depth" -ge 10 ]; then
        echo "watch-ci: run $cancelled is $follow_label, but 10 superseding commits have already been followed; stopping" >&2
        verdict=1
        follow_sha=
    else
        report="$report
$follow_label"
    fi
fi

printf '%s\n' "$report"
[ -z "$out" ] || printf '%s\n' "$report" >"$out"

if [ -n "$follow_sha" ]; then
    # The newer commit's verdict is this one's, every other workflow here still counting.
    echo "watch-ci: following $follow_sha, which carries this commit's code" >&2
    next=$(mktemp) || exit 2
    trap 'rm -f "$next"' EXIT INT TERM
    WATCH_CI_DEPTH=$((depth + 1)) sh "$0" -R "$repo" "$follow_sha" "$next"
    followed=$?
    [ -z "$out" ] || cat "$next" >>"$out"
    [ "$followed" = 0 ] || verdict=1
fi

[ "$verdict" = 0 ] || echo "watch-ci: FAILED for $sha" >&2
exit "$verdict"
