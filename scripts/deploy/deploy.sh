#!/bin/sh

# SPDX-FileCopyrightText: 2026 quissicutdeus
#
# SPDX-License-Identifier: AGPL-3.0-or-later

# Deploys one target, dev or main, on hoth. Runs as the fivem account, which owns
# /opt/fivem-<target> and runs every container there rootless, installed as
# ~/bin/mica-deploy.sh and pinned by that account's authorized_keys as a forced
# command whose argument is the target:
#
#   command="/home/fivem/bin/mica-deploy.sh dev",no-port-forwarding,no-X11-forwarding,\
#   no-agent-forwarding,no-pty ssh-ed25519 AAAA... mica-ci-deploy-dev
#
# .forgejo/workflows/build-test.yml opens an SSH session with that key; sshd runs this instead of
# whatever the session asked for, so the key, not the session, picks the target. The session
# picks only the phase, by asking for one of two commands, and anything else is refused:
#
#   prepare SHA   build that commit's resource and demo image beside the live ones, touching
#                 neither: nothing a server or the site reads changes
#   deploy SHA    put that commit live, from what `prepare` built or, without it, building first
#
# No command at all, which is also how it is run by hand, deploys the branch's newest commit.
# CI prepares while its checks run and deploys once they are green. See scripts/deploy/README.md.
set -eu
umask 002

die() {
    echo "mica-deploy: $*" >&2
    exit 1
}

target=${1:-}
case $target in
    dev) rcon_port=30121 ;;
    main) rcon_port=30120 ;;
    *) die "usage: $0 dev|main (the forced command names the target; got '$target')" ;;
esac

# sshd puts what the session asked for here; run by hand there is no such variable.
request=${SSH_ORIGINAL_COMMAND:-}
phase=deploy
sha=
if [ -n "$request" ]; then
    phase=${request%% *}
    sha=${request#* }
    case $phase in
        prepare | deploy) ;;
        *) die "refused: a session may ask for 'prepare SHA' or 'deploy SHA' and nothing else" ;;
    esac
    case $sha in
        *[!0-9a-f]*) die "refused: '$phase' takes one full commit id" ;;
    esac
    [ "${#sha}" -eq 40 ] || die "refused: '$phase' takes one full commit id"
fi

# systemctl --user and rootless podman find this account's manager and store through it, and
# an SSH session with no PAM login may not have it set.
XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
export XDG_RUNTIME_DIR

# One job at a time on hoth, whatever started it, and shared with the smoke and integration
# runs (mica-smoke-release.sh takes the same file). Everything below operates on a single
# working tree: it git-resets it, reinstalls its node_modules and rebuilds its dist. Two of
# these at once is two `git reset --hard` in one checkout and two `pnpm install` writing one
# `node_modules` -- and it has happened, twice concurrently for ~2.5 minutes on 2026-08-27,
# with both runs reporting success. A deploy rebuilding an image under a smoke run that is
# about to start a container from it is how an integration run died on 2026-10-06 (MICA-315).
#
# `-w 1800`, not `-n`: a deploy that arrives mid-run should land after it, not be dropped.
# Thirty minutes is far past a normal run and short of hanging forever. Created 0644: the
# smoke wrapper refuses a lock file that is writable by group or others.
lock=$XDG_RUNTIME_DIR/mica-hoth.lock
[ ! -L "$lock" ] || die "$lock is a symlink; it must be a plain file of this account's own"
(
    umask 022
    : >>"$lock"
)
exec 9>>"$lock"
flock -w 1800 9 || die "another job has held $lock for 30 minutes; refusing to pile on"
# The holder line, which a job waiting behind this one prints; emptied on the way out.
printf '%s\n' "mica-deploy.sh $target pid $$ since $(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$lock"
trap ': >"$lock"' EXIT

# MICA_DEPLOY_ROOT, and MICA_DEPLOY_RCON_PORT and MICA_DEPLOY_POLL_SECONDS below, are for
# server/__tests__/deployScript.test.ts. An SSH session cannot set them.
root=${MICA_DEPLOY_ROOT:-/opt}/fivem-$target
live=$root/server-data/vendor/mica
cd "$live"

# From the home Forgejo, where mica lives since 2026-11-23 (GitHub keeps a copy), over
# SSH with the read-only deploy key that ~/.ssh/config names forgejo-mica.
git fetch git@forgejo-mica:quissicutdeus/mica.git "$target"
sha=${sha:-$(git rev-parse FETCH_HEAD)}
# The commit CI checked, not whatever the branch has reached since, and only one that is on
# this key's own branch.
git merge-base --is-ancestor "$sha" FETCH_HEAD || die "$sha is not on $target"

# Two pushes' runs can finish out of order. The older one must not put the older commit back.
if [ "$(git rev-parse HEAD)" != "$sha" ] && git merge-base --is-ancestor "$sha" HEAD; then
    echo "mica-deploy: $target already runs $(git rev-parse HEAD), which is newer than $sha; nothing to do"
    exit 0
fi

# Everything is built here, in a worktree of the live checkout with its own node_modules and
# dist, so a build that fails, or that CI then rejects, was never where a server reads. It is
# kept between deploys, for its node_modules.
stage=$HOME/stage/mica-$target
ready=$stage.ready
next=localhost/mica-$target:next
revision=org.opencontainers.image.revision

# --ignore-scripts: same reason the Dockerfile and CI use it -- the root "prepare" script
# installs dev git hooks into the submodule's git dir, which a deploy has no use for.
#
# build:nocheck, not build: Verify has type-checked this very commit, and nothing goes live
# until it is green. The branch is passed because a detached worktree has none to read.
build_resource() {
    cd "$stage"
    CI=true pnpm install --frozen-lockfile --ignore-scripts
    GITHUB_REF_NAME=$target GITHUB_SHA=$sha pnpm build:nocheck
}

# The demo site. The build args are the ones compose.yaml passes; the VITE_MICA_* ones are left
# out, so the Dockerfile's own empty defaults apply. Podman keeps no HEALTHCHECK in an OCI
# image, so the unit states the probe itself.
#
# From the commit's own files in a directory of their own, not from the worktree: the resource
# build beside this one is rewriting files there.
#
# Only main's binary is packed. UPX takes 25 seconds of every deploy to save about 4 MB
# (Dockerfile), which means nothing to a dev site that is rebuilt on every push.
build_image() {
    compress=1
    [ "$target" = main ] || compress=0
    rm -rf "$stage.context"
    mkdir "$stage.context"
    git -C "$stage" archive --output="$stage.context.tar" "$sha"
    tar -xf "$stage.context.tar" -C "$stage.context"
    rm -f "$stage.context.tar"
    podman build \
        --build-arg GIT_BRANCH="$target" \
        --build-arg GIT_SHA="$sha" \
        --build-arg MICA_CALVER="$(date +%Y.%m.%d).1" \
        --build-arg COMPRESS_BINARY="$compress" \
        --label "$revision=$sha" \
        -t "$next" \
        -f "$stage.context/Dockerfile" "$stage.context"
    rm -rf "$stage.context"
}

# Both at once, each to its own log, printed whole so the two do not interleave. `ready` names
# the commit only after both have succeeded. nice: the game servers share these cores.
prepare() {
    rm -f "$ready"
    mkdir -p "$HOME/stage"
    if ! git -C "$stage" checkout --force --detach "$sha" 2>/dev/null; then
        rm -rf "$stage"
        git worktree prune
        git worktree add --detach "$stage" "$sha"
    fi
    git -C "$stage" clean -fd
    renice -n 10 -p $$ >/dev/null
    build_resource >"$stage.resource.log" 2>&1 &
    resource=$!
    build_image >"$stage.image.log" 2>&1 &
    image=$!
    failed=
    wait "$resource" || failed="$failed resource"
    wait "$image" || failed="$failed image"
    cat "$stage.resource.log" "$stage.image.log"
    [ -z "$failed" ] || die "the build failed:$failed. Nothing live was touched"
    printf '%s\n' "$sha" >"$ready"
}

is_ready() {
    [ "$(cat "$ready" 2>/dev/null)" = "$sha" ] &&
        [ -d "$stage/dist/server" ] &&
        [ "$(podman image inspect --format "{{index .Labels \"$revision\"}}" "$next" 2>/dev/null)" = "$sha" ]
}

if is_ready; then
    echo "mica-deploy: $sha is already built"
else
    prepare
fi
if [ "$phase" = prepare ]; then
    echo "prepared $target @ $sha"
    exit 0
fi

git reset --hard "$sha"

# Re-install this script from the checkout it just reset, so a change to it reaches hoth with
# the next deploy and nobody has to copy it there by hand: on 2026-08-27 exactly that drift
# left a deploy fix unapplied across two failed runs. rename(2) rather than a copy in place: a
# shell reads a script as it runs it, so overwriting this file mid-run would corrupt whatever
# it has not read yet. The new version therefore takes effect on the NEXT deploy, not this one.
#
# So are the two smoke scripts the release and integration workflows reach. All three only from
# dev: they are one copy on the box, and main is behind dev. A main deploy that put back a
# script from before `prepare` existed would answer dev's next `prepare` with a whole deploy.
reinstall() { # SOURCE NAME
    install -m 755 "$1" "$HOME/bin/.$2.new"
    mv -f "$HOME/bin/.$2.new" "$HOME/bin/$2"
}
if [ "$target" = dev ]; then
    reinstall scripts/deploy/deploy.sh mica-deploy.sh
    reinstall scripts/deploy/smoke-release.sh smoke-release.sh
    reinstall scripts/deploy/mica-smoke-release.sh mica-smoke-release.sh
fi

# The built resource, copied beside the live one and then renamed into its place, so a server
# that restarts now reads all of the old build or all of the new. dist/ is the whole of it: the
# bundles carry their dependencies, so the live checkout needs no node_modules.
#
# Group-writable, as the checkout is (setgid directories, umask 002 above): the bundler chmods
# dist/ after writing it, which locks the group out. Capital X so only directories and
# already-executable files keep +x. Only dist/: a chmod over node_modules once rewrote modes in
# pnpm's shared store, through its hardlinks, and took the main deploy down.
rm -rf dist.new dist.old
cp -R "$stage/dist" dist.new
chmod -R g+rwX dist.new
[ ! -d dist ] || mv dist dist.old
mv dist.new dist
rm -rf dist.old

podman tag "$next" "localhost/mica-$target:local"

# The unit comes from the checkout too, so a change to it lands with the deploy that carries it.
# Notify=healthy in it makes the restart wait until the new container answers its probe, and
# fail when it never does.
mkdir -p "$HOME/.config/containers/systemd"
install -m 644 "scripts/deploy/mica-$target.container" "$HOME/.config/containers/systemd/"
systemctl --user daemon-reload
systemctl --user restart "mica-$target.service"
podman image prune -f >/dev/null

# Reload the resource on the FiveM server, which reads it off disk once, at load, and never
# again. The password is in the checkout's .env, 0600 and this account's.
#
# A bare assignment and an explicit emptiness check -- never `export VAR=$(...)`, whose status
# is export's rather than the command's. That hid this exact failure for two days: every deploy
# sent an RCON packet with a blank password, and the resource was never reloaded.
env_file=$root/.env
rcon_password=$(sed -n 's/^RCON_PASSWORD=//p' "$env_file" | head -n 1)
[ -n "$rcon_password" ] || die "no RCON_PASSWORD in $env_file -- the demo was rebuilt but micaOS was NOT reloaded"

RCON_PASSWORD=$rcon_password RCON_PORT=${MICA_DEPLOY_RCON_PORT:-$rcon_port} python3 - <<'PYEOF'
import os, re, socket, sys, time

pw = os.environ["RCON_PASSWORD"]
port = int(os.environ["RCON_PORT"])
poll = float(os.environ.get("MICA_DEPLOY_POLL_SECONDS", "6"))


def rcon(command, failed, may_miss=False):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(5)
    s.sendto(b"\xff\xff\xff\xffrcon " + pw.encode() + b" " + command.encode(), ("127.0.0.1", port))
    try:
        reply = s.recvfrom(65535)[0].decode(errors="replace")
    except OSError as e:
        if may_miss:
            return ""
        # Fail, do not warn. A reload that silently did not happen is precisely
        # the bug this step exists to have stopped having.
        sys.exit(f"rcon: no response to '{command}' from 127.0.0.1:{port} ({e}) -- {failed}")
    if "Invalid password" in reply:
        sys.exit(f"rcon: server rejected the password -- {failed}")
    return reply


# The resource is `mica` (MICA-274). This line said `micaOS` from the rename until
# 2026-10-01, FXServer answered "Couldn't find resource micaOS.", and since only a
# wrong password failed, every deploy reported a reload that never happened.
reply = rcon("restart mica", "micaOS NOT reloaded")
print(reply.strip())
# Success has to be shown, not assumed: FXServer answers a restart it performed with
# "Stopping resource mica", and anything else (an unknown resource, a refused
# command) is a reload that did not happen.
if "Stopping resource mica" not in reply:
    sys.exit("rcon: the server did not restart mica -- micaOS NOT reloaded")

# Bring the server's database up to date with the code now running on it, with no backup first:
# mica never does this itself (docs/schema-and-services.md), and these two servers hold test
# data. The apply answers after its RCON reply has gone, so its result is asked for until there
# is one, and anything but "up to date" fails the deploy.
#
# Slowly, and an unanswered question is asked again: FXServer takes a handful of RCON commands
# at once and then about one every five seconds, and drops the rest without a word. Asking
# every two seconds failed the first deploy that tried this, over an apply that had worked.
unapplied = "the new code is live, but its database is NOT up to date"
rcon("micaschema apply", unapplied)
status = "no answer"
deadline = time.monotonic() + 180
while time.monotonic() < deadline:
    time.sleep(poll)
    reply = rcon("micaschema status", unapplied, may_miss=True)
    found = re.search(r"\[micaschema\] last apply: (.+)", reply)
    status = found.group(1).strip() if found else "no answer"
    if status not in ("running", "no answer"):
        break
if status != "up to date":
    sys.exit(f"micaschema apply: {status} -- {unapplied}; the server's console says why")
print("the database is up to date")
PYEOF

echo "reloaded micaOS on 127.0.0.1:$rcon_port"
echo "deployed $target @ $sha"
