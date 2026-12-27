# syntax=docker/dockerfile:1.29

# ---------------------------------------------------------------------------
# 1. The static assets.
# ---------------------------------------------------------------------------
# Alpine is safe here specifically because pnpm-lock.yaml carries the musl
# bindings for both native pieces Vite 8 builds with -- @rolldown/binding-
# linux-x64-musl and lightningcss-linux-x64-musl. Without those in the lock,
# --frozen-lockfile on musl would fail at `vite build` with a missing binding.
FROM node:26-alpine AS web

# Every RUN below pipes. Without pipefail only the *last* command's status counts,
# so a `find` that failed would sail through as long as the `while` after it
# succeeded. Alpine's /bin/sh is busybox, so this names ash explicitly.
SHELL ["/bin/ash", "-o", "pipefail", "-c"]

# No `packageManager` field in the root package.json to corepack from, so pin to
# the major .forgejo/workflows/build-test.yml pins (`pnpm-version: [11]`) -- the
# container and CI must not disagree about lockfile format.
RUN npm install -g pnpm@12 --no-fund --no-audit && apk add --no-cache brotli

WORKDIR /app

# Manifests only, so editing a .svelte file does not reinstall 300 packages.
# pnpm-lock.yaml has four importers -- `.`, `web`, `sdk` and `shared` -- so these
# are the complete input to the resolver. `sdk` became one in MICA-172 and
# `shared` in MICA-186; before that each was a plain directory that needed no
# manifest of its own here.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json ./web/package.json
COPY sdk/package.json ./sdk/package.json
COPY shared/package.json ./shared/package.json

# --ignore-scripts is load-bearing for two reasons:
#   1. The root package.json has `"prepare": "simple-git-hooks"`. pnpm runs the
#      root project's own lifecycle scripts, and that is NOT governed by
#      pnpm-workspace.yaml's allowBuilds/onlyBuiltDependencies (those govern
#      *dependencies*). With no .git in the context it has no git root to write
#      to. Whether it exits non-zero is version-dependent; don't bet a build.
#   2. @playwright/test is a `web` devDep whose transitive postinstall downloads
#      ~500MB of browsers, and `--filter web...` pulls web's devDeps in.
# Nothing is lost: allowBuilds already sets `esbuild: false`, so esbuild's
# postinstall does not run locally or in CI either.
#
# --filter web... drops the root devDeps entirely (typescript, vitest,
#   playwright, concurrently) -- `vite build` touches none of them.
# package-import-method=copy because the store is a cache mount on another
#   filesystem: pnpm's hardlinks would EXDEV and fall back to copying anyway,
#   one warning per package.
RUN --mount=type=cache,id=mica-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --ignore-scripts \
      --filter web... \
      --store-dir=/pnpm/store \
      --config.package-import-method=copy

# web/vite.config.ts reaches outside web/ for three things: `import pkg from
# '../package.json'` (already copied), the @shared alias -> ../shared, and
# @mica/sdk -> ../sdk.
#
# That third one is why the image build broke on MICA-172 and stayed broken
# for six pushes. The SDK used to live under web/src/, so `COPY web/` brought it
# along and nothing here had to name it; once it moved to a root-level package,
# every local gate still passed -- they all run against a working tree that has
# the directory -- and only the image, which is assembled from an explicit file
# list, could notice. `pnpm verify` cannot catch a missing COPY by construction.
COPY shared/ ./shared/
COPY sdk/ ./sdk/
COPY web/ ./web/
# `scripts/generate-catalog.js` runs after the build below. It reads the add-on
# manifests out of `web/src/apps` and the SDK's own `isCatalogEntry`, both already
# here, and resolves esbuild from `web` -- root devDependencies are not installed
# in this image and it must not need them.
COPY scripts/ ./scripts/

# The landing page: plain hand-written HTML/CSS with two screenshots copied in
# (never hotlinked), no build step of its own -- these bytes are copied
# straight into the served tree below, unmodified. Kept out of `web/` because
# it is not part of the Vite bundle and Vite must not process it.
COPY docker/landing/ ./landing/

# The SDK docs, https://docs.mica.gg/, built into `web/docs`. Above the ARGs, so an image
# whose sources did not change does not render them again. The script checks what it built
# and fails rather than write pages for the wrong surface, and that fails this image.
RUN pnpm --filter web docs:sdk

# Declared here, not at the top, so they cannot invalidate the install layers.
# getGitInfo() in web/vite.config.ts takes the env path only when BOTH are
# non-empty; otherwise it shells out to `git rev-parse`, which is exactly why
# .git stays out of the build context. GITHUB_SHA is .substring(0,7)'d, so a
# full 40-char sha is fine to pass.
ARG GIT_BRANCH=main
ARG GIT_SHA=unknown
ARG MICA_CALVER=

# MICA-234: what an owner disables, docks and seeds without editing TypeScript. Default
# empty means the unconfigured phone -- nothing disabled, the built-in dock, no seeded
# contacts -- which is what every `pnpm demo` and the CI `container` job build today.
# `shared/ownerConfig.ts` parses these same three shapes for the live resource, reading
# them off `mica_disabled_apps`, `mica_default_dock` and `mica_default_contacts` at
# runtime; baking them in here instead lets the mock transport answer `shell:ownerConfig`
# the same way without a FiveM server behind it, so the demo shows what a configured
# owner actually gets rather than always the default. Contacts are the one exception on
# the real resource -- the server seeds them into rows rather than answering them from
# `shell:ownerConfig` -- but the mock has no rows to seed, so it reads this convar
# directly; see web/src/nui/mocks/registry.ts.
ARG VITE_MICA_DISABLED_APPS=
ARG VITE_MICA_DEFAULT_DOCK=
ARG VITE_MICA_DEFAULT_CONTACTS=

# No font knob here on purpose. The `mica:trim-fonts` plugin in
# web/vite.config.ts drops the unused subsets and the legacy `.woff` fallback for
# EVERY build -- the FiveM NUI bundle carried the same 895KB of cyrillic, greek,
# math and symbols faces this image would have, so it was never a container
# problem to solve with a container flag. Change the subset list at that source
# and both builds follow.

# The demo hosts its own add-on catalog, and the origin is derived here rather
# than passed in.
#
# MICA-126 built the whole remote-install path -- fetch, host allowlist,
# SHA-256 verification, sandboxed iframe -- and left it reachable only by
# hand-writing a catalog. This image already serves the add-on bundles at
# /demo/addons/<id>.js (MICA-221 moved the demo bundle off `/` to make room for
# the landing page there), so the one missing piece was a catalog beside them
# and two values telling the shell where to look. Both are empty in a stock
# build, which is MICA-126's deliberate default and is unchanged everywhere but
# here. The host half of the allowlist, `VITE_MICA_ADDON_HOSTS`, stays a bare
# host with no path -- the shell checks a fetched bundle's URL by host, never
# by path, so the `/demo` prefix below only has to agree with where the files
# actually land, not with this value.
#
# Derived from GIT_BRANCH, which compose and scripts/deploy/deploy.sh already
# pass, rather than added as build args of its own: one value decides both, so
# the demo's add-on path cannot disagree with the branch it was built from.
#
# MICA-311: this is the one web build that switches the dev add-on path on
# (`?addonDev=<loopback URL>` loads an add-on from the author's own machine), so that
# someone can try an add-on against the public demo without a checkout. It is set as a
# prefix on the `pnpm --filter web build` below and nowhere else -- not an ARG, so no
# `docker build --build-arg` can change it, and not an ENV, so it reaches no other command.
# The game resource is never built in this image, and `scripts/check-no-dev-addon.js`
# fails `pnpm build` if the path appears in the output a player's game loads. The opposite
# direction is asserted by `pnpm demo:smoke`: this image's bundle must contain the path,
# or the flag silently stopped taking effect.
#
# An unstamped build gets no catalog rather than a failed build. A catalog entry
# needs a version and the phone's own apps do not state one, so the build stamp
# is the only honest answer -- and `pnpm demo`, or any `docker compose up --build`
# with nothing exported, supplies none. Failing there would have broken the
# ordinary local demo to serve the deployed one, so it says what it skipped and
# why instead.
#
# `set -eu` is load-bearing here and was missing before MICA-234 touched this block:
# every statement below is `;`-separated, not `&&`-chained, so without it a failing
# `pnpm --filter web build` does not stop the script -- the trailing catalog if/elif
# still runs, its `echo`s still exit 0, and that becomes the RUN's exit status. A
# broken web build passed as a successful `docker build`, caught only later (if at
# all) by the container failing its healthcheck.
RUN set -eu; \
    case "$GIT_BRANCH" in \
      main) ADDON_ORIGIN="https://mica.gg" ;; \
      dev)  ADDON_ORIGIN="https://dev.mica.gg" ;; \
      *)    ADDON_ORIGIN="" ;; \
    esac; \
    export ADDON_ORIGIN; \
    if [ -n "$ADDON_ORIGIN" ]; then \
      VITE_MICA_ADDON_CATALOG="$ADDON_ORIGIN/demo/addons/catalog.json"; \
      VITE_MICA_ADDON_HOSTS="${ADDON_ORIGIN#https://}"; \
      export VITE_MICA_ADDON_CATALOG VITE_MICA_ADDON_HOSTS; \
    fi; \
    export VITE_MICA_DISABLED_APPS VITE_MICA_DEFAULT_DOCK VITE_MICA_DEFAULT_CONTACTS; \
    node scripts/warn-owner-config.js; \
    GITHUB_REF_NAME="$GIT_BRANCH" GITHUB_SHA="$GIT_SHA" MICA_CALVER="$MICA_CALVER" \
      VITE_MICA_ADDON_DEV=1 \
      pnpm --filter web build; \
    if [ -n "$ADDON_ORIGIN" ] && [ -n "$MICA_CALVER" ]; then \
      MICA_CALVER="$MICA_CALVER" \
        node scripts/generate-catalog.js "$ADDON_ORIGIN" dist/web/addons; \
    elif [ -n "$ADDON_ORIGIN" ]; then \
      echo "catalog: skipped -- MICA_CALVER is empty, so there is no version to publish."; \
      echo "catalog: the Store will list only bundled apps in this image. A stamped build"; \
      echo "catalog: (compose passes MICA_CALVER through when it is set) produces one."; \
    fi; \
    node scripts/generate-catalog.js --public dist/public dist/web/addons

# MICA-237: the *public* catalog, the one a stock server's Store points at, is the last
# line of that RUN and is deliberately not inside the `if` above. That `if` is about the
# demo -- it needs an origin the demo will be served from and a build stamp to version its
# entries -- and the public catalog needs neither: it lives at
# https://mica.gg/addons/sdk-<contract>/catalog.json whatever branch built the image, and
# it lists only add-ons the resource does not already ship, which today is none. Emitting
# it on every build, unstamped ones included, is what lets `pnpm demo:smoke` and the CI
# container job assert it on any branch instead of on the two that happen to have an
# origin. It is written to `dist/public`, not into `dist/web`, so it never rides into the
# `demo/` copy below; the assembly step puts it at the site root.

# The catalog is generated against `dist/web/addons`, after the build rather than
# before it: `web/scripts/build-addons.mjs` empties `web/public/addons` on every
# run, so a catalog written there first is deleted, and one copied in from the
# host would carry that host's hashes. The bundles embed their own module paths
# (rolldown writes them into `//#region` comments even minified), so a bundle
# built on the box and one built here are not byte-identical -- and a catalog
# whose sha256 came from the wrong one fails every install with a hash mismatch.

# Assemble the tree mica-serve actually ships: the phone bundle under `demo/`,
# the landing page at the root, the public add-on catalog under `addons/`, and the SDK
# docs under `docs/`, which hoth's Caddy serves as docs.mica.gg (the ansible repo's
# stacks/cfaddy). `docs/build.txt` names the commit, for the deploy to check it is live.
# `dist/web` stays exactly where `web/vite.config.ts`'s `build.outDir` puts it
# (AGENTS.md §2.6 -- that path is not this Dockerfile's to move); this only
# rearranges *this image's own copy* of it afterward; a `pnpm build` run outside Docker, and everything
# `scripts/pack-resource.js` and `scripts/generate-barrels.js` read, never see
# `dist/site` at all. `docker/serve/main.go` routes on this same `demo/` prefix.
RUN set -eu; \
    mkdir -p dist/site; \
    cp -R dist/web dist/site/demo; \
    cp -R landing/. dist/site/; \
    cp -R dist/public/. dist/site/; \
    cp -R web/docs dist/site/docs; \
    printf '%s\n' "$GIT_SHA" > dist/site/docs/build.txt

# Sidecars for the server's precompressed negotiation. Deliberately not the
# .woff2 or the images -- they are already compressed, and a .br of them comes
# out larger than the original. Files under 1KB are skipped for the same reason.
# A shell loop rather than `find -exec`, because busybox gzip has no -k. One batch of files
# per core at a time: brotli's best setting is slow and runs on one core per file. xargs fails
# when any batch does, and `set -e` inside is what makes a batch fail on its first bad file.
RUN set -eu; \
    find /app/dist/site -type f -size +1k \
      \( -name '*.js' -o -name '*.css' -o -name '*.html' \
         -o -name '*.svg' -o -name '*.json' -o -name '*.map' \) -print0 \
    | xargs -0 -n 8 -P "$(nproc)" sh -c 'set -e; \
        for f; do \
          brotli -q 11 -f -o "$f.br" "$f"; \
          gzip -9 -c "$f" > "$f.gz"; \
        done' sh

# Drop the identity copy of everything that got a .gz -- ~760KB of duplicate
# bytes. The server inflates them back into memory at startup (see load() in
# docker/serve/main.go); the gzip decoder is stdlib, so this costs no dependency
# and a few milliseconds once. Keyed off the .gz existing, so the sub-1KB files
# that skipped compression above keep their originals.
RUN set -eu; \
    find /app/dist/site -type f -name '*.gz' \
    | while IFS= read -r gz; do rm -f "${gz%.gz}"; done

# ---------------------------------------------------------------------------
# 2. The server binary.
# ---------------------------------------------------------------------------
FROM golang:1-alpine AS server

# Every RUN below pipes. Without pipefail only the *last* command's status counts,
# so a `find` that failed would sail through as long as the `while` after it
# succeeded. Alpine's /bin/sh is busybox, so this names ash explicitly.
SHELL ["/bin/ash", "-o", "pipefail", "-c"]

WORKDIR /src
COPY docker/serve/go.mod ./
COPY docker/serve/main.go ./
# Stdlib only -- no `go mod download`, no network, no lockfile. CGO_ENABLED=0 is
# what makes it static, and it also keeps the pure-Go resolver (which nothing
# here reaches anyway, since no name is ever resolved).
RUN --mount=type=cache,id=mica-go-build,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/mica-serve . \
 && if ldd /out/mica-serve 2>/dev/null | grep -q '=>'; then \
      echo 'mica-serve is dynamically linked; it cannot run in scratch' >&2; \
      exit 1; \
    fi

# Pack the binary: 6.07MB -> 2.38MB, which is the single largest saving
# available here since the binary is most of the image.
#
# `--best` and not `--lzma` on purpose. LZMA reaches 1.89MB but costs ~640ms of
# self-decompression on every exec versus ~165ms for --best, and HEALTHCHECK
# execs this binary every 30 seconds -- half a second of CPU per probe to save
# another 0.5MB is the wrong side of the trade.
#
# The cost that remains is real: ~165ms added to container start, and a packed
# binary is opaque to `strings`/`nm` and can trip heuristic AV scanners. Set
# COMPRESS_BINARY=0 to ship it plain.
ARG COMPRESS_BINARY=1
RUN if [ "$COMPRESS_BINARY" = "1" ]; then \
      apk add --no-cache upx >/dev/null && \
      upx -q --best /out/mica-serve >/dev/null && \
      upx -qt /out/mica-serve >/dev/null; \
    fi

# ---------------------------------------------------------------------------
# 3. The image: one binary and one directory.
# ---------------------------------------------------------------------------
FROM scratch

LABEL org.opencontainers.image.source="https://github.com/quissicutdeus/mica"
LABEL org.opencontainers.image.licenses="AGPL-3.0-or-later"
LABEL org.opencontainers.image.description="micaOS NUI bundle, served standalone in mock mode"

COPY --from=server /out/mica-serve /mica-serve
COPY --from=web    /app/dist/site   /www

# Numeric on purpose. A named USER would mean shipping an /etc/passwd whose only
# job is translating a name this image never prints back into this same number.
# 8080 is above 1024, so no capability is involved either.
USER 65532:65532

ENV PORT=8080

# The zone database is compiled into the binary (`import _ "time/tzdata"` in
# docker/serve/main.go), so this needs no tzdata package and no
# /usr/share/zoneinfo -- the image is still one binary and one directory.
#
# Override per run with `-e TZ=Europe/Berlin`. Note that bind-mounting
# /etc/localtime will NOT win against this: Go consults /etc/localtime only when
# $TZ is unset, and this line always sets it. To follow the host instead, pass
# the host's own zone explicitly -- see docs/demo-container.md.
#
# This only moves the server's log timestamps. The phone's clock and every
# message timestamp are rendered in the browser from the *viewer's* system zone.
ARG TZ=America/Los_Angeles
ENV TZ=${TZ}

EXPOSE 8080

# JSON array = exec form. The string form needs a shell to parse it and there is
# none here -- `HEALTHCHECK CMD wget ...` is the usual thing written on this line
# and it cannot work. The probe is a mode of the server binary instead.
HEALTHCHECK --interval=30s --timeout=3s --start-period=2s --retries=3 \
  CMD ["/mica-serve", "-health"]

ENTRYPOINT ["/mica-serve"]
