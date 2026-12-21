#!/bin/sh

# SPDX-FileCopyrightText: 2026 quissicutdeus
#
# SPDX-License-Identifier: AGPL-3.0-or-later

# Probe what a Forgejo job token can reach, and exit non-zero if it reaches more than the
# workflows need (MICA-458):
#
#   TOKEN=<job token> scripts/check-job-token.sh
#
# Forgejo ignores a workflow's `permissions:` block, so nothing in the YAML narrows the
# token a job is handed; what it can do is a fact about the server and the repository's
# settings, and only asking it answers. The workflows do need it to write this repository
# (docs.yml force-pushes gh-pages, release.yml pushes a tag and creates the release), so
# "read-only" is not the goal. The goal is that it stays a repository-write token and never
# becomes an administrator's: a Forgejo upgrade or a settings change that widens it would
# otherwise be silent, and every step of every job, third-party actions included, holds it.
#
# Read-only against this repository: the writes the workflows already perform are the
# evidence that write works here. The one write it makes is to a different repository, on
# purpose, and it expects to be refused.
#
# Four kinds of probe, each printed on its own line:
#
#   control   the repository itself must answer 200. Without it a dead token, a wrong
#             server or a wrong repository would make every refusal below read as a pass.
#   posture   the permissions Forgejo reports for the token on that repository: `admin`
#             must be false. `push` is reported, and must be true (the workflows write).
#   refused   endpoints that need repository administration: hooks, deploy keys, Actions
#             secrets, collaborators. Each must answer 401, 403 or 404, never 200.
#   cross     a write to another repository. `<owner>/mica-token-probe` is a public, empty
#             repository that exists only for this: the token must be able to read it (its
#             control, so a renamed or deleted probe repo fails loudly instead of "refusing"
#             by not being there) and must be refused a `POST /labels`, which needs push
#             rights on it. A label rather than an issue, because any signed-in user may open
#             an issue on a public repository. Its issue tracker stays enabled, because with
#             it off the labels endpoint answers 404 whatever the token's rights. If the
#             write is accepted (201) the check fails, and deletes the label so the probe
#             repository stays empty.
#
# Environment: TOKEN (required), GITHUB_SERVER_URL and GITHUB_REPOSITORY (set by the runner;
# FORGEJO_URL and CHECK_JOB_TOKEN_REPO override them, for a run off the runner), and
# CHECK_JOB_TOKEN_PROBE_REPO for the probe repository (default `<owner>/mica-token-probe`).

server=${FORGEJO_URL:-${GITHUB_SERVER_URL:-}}
repo=${CHECK_JOB_TOKEN_REPO:-${GITHUB_REPOSITORY:-}}

if [ -z "${TOKEN:-}" ] || [ -z "$server" ] || [ -z "$repo" ]; then
    echo "check-job-token: TOKEN, GITHUB_SERVER_URL and GITHUB_REPOSITORY must all be set." >&2
    echo "A probe with nothing to ask is not a pass." >&2
    exit 2
fi

body=$(mktemp) || exit 2
trap 'rm -f "$body"' EXIT INT TERM
api="$server/api/v1/repos/$repo"
probe_repo=${CHECK_JOB_TOKEN_PROBE_REPO:-${repo%%/*}/mica-token-probe}
probe_api="$server/api/v1/repos/$probe_repo"
failures=0

fail() {
    echo "check-job-token: FAIL $*" >&2
    failures=$((failures + 1))
}

# status <path>: the HTTP status for a GET, with the body left in $body. A transport
# failure is status 000, which no probe below accepts as an answer.
status() {
    curl -sS -o "$body" -w '%{http_code}' -H "Authorization: token $TOKEN" "$api$1" 2>/dev/null || echo 000
}

# call <method> <url> [json]: any other request with the job token, status printed, body in $body.
call() {
    if [ $# -ge 3 ]; then
        curl -sS -o "$body" -w '%{http_code}' -X "$1" -H "Authorization: token $TOKEN" \
            -H 'Content-Type: application/json' --data "$3" "$2" 2>/dev/null || echo 000
    else
        curl -sS -o "$body" -w '%{http_code}' -X "$1" -H "Authorization: token $TOKEN" "$2" 2>/dev/null || echo 000
    fi
}

code=$(status '')
echo "control  GET /repos/$repo -> $code"
if [ "$code" != 200 ]; then
    fail "the control read answered $code, not 200: the token, the server or the repository is wrong, so the refusals below would prove nothing"
    exit 1
fi

perms=$(grep -o '"permissions":{[^}]*}' "$body" | head -n 1)
if [ -z "$perms" ]; then
    fail "the repository answer carries no \"permissions\" object, so the token's posture cannot be read"
    exit 1
fi
echo "posture  $perms"
case $perms in
    *'"admin":false'*) ;;
    *) fail "the job token is an administrator of $repo ($perms)" ;;
esac
case $perms in
    *'"push":true'*) ;;
    *) fail "the job token cannot push to $repo ($perms), which docs.yml and release.yml need" ;;
esac

for path in /hooks /keys /actions/secrets /collaborators; do
    code=$(status "$path")
    echo "refused  GET $path -> $code"
    case $code in
        401 | 403 | 404) ;;
        *) fail "GET $path answered $code; an administration endpoint must refuse a job token" ;;
    esac
done

code=$(call GET "$probe_api")
echo "cross    GET /repos/$probe_repo -> $code (control)"
if [ "$code" != 200 ]; then
    fail "the probe repository $probe_repo answered $code, not 200: it was renamed, deleted or made unreadable, so a refused write there would prove nothing. Recreate it (public, empty, issues enabled) or set CHECK_JOB_TOKEN_PROBE_REPO"
else
    code=$(call POST "$probe_api/labels" '{"name":"job-token-probe","color":"cccccc"}')
    echo "cross    POST /repos/$probe_repo/labels -> $code"
    case $code in
        401 | 403 | 404) ;;
        201)
            fail "the job token CREATED a label in $probe_repo: it can write to a repository other than $repo"
            id=$(grep -o '"id":[0-9]*' "$body" | head -n 1 | cut -d: -f2)
            if [ -n "$id" ]; then
                del=$(call DELETE "$probe_api/labels/$id")
                echo "cross    DELETE /repos/$probe_repo/labels/$id -> $del (cleanup)"
                case $del in
                    200 | 204) ;;
                    *) fail "could not delete the label (id $id) the probe made in $probe_repo; remove it by hand, the repository must stay empty" ;;
                esac
            else
                fail "the probe's label has no readable id in the answer; look for a stray label in $probe_repo and remove it"
            fi
            ;;
        *) fail "POST /labels in $probe_repo answered $code, which is neither a refusal nor an accepted write; nothing was proven" ;;
    esac
fi

if [ "$failures" -gt 0 ]; then
    echo "check-job-token: $failures probe(s) failed. If the job token was widened on purpose, say so here and in the CI docs; otherwise narrow it in the repository's or the server's Actions settings." >&2
    exit 1
fi
echo "check-job-token: the job token writes $repo, administers nothing, and cannot write $probe_repo."
