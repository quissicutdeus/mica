# An `overrides` edit makes an offline pnpm install re-resolve and fail

Found 2026-12-21 on MICA-402, dropping the `svelte-eslint-parser` override.

Editing `overrides:` in `pnpm-workspace.yaml` throws away the lockfile's "up to
date, resolution step is skipped" shortcut, so pnpm re-resolves every package,
not just the overridden one. `pnpm install --offline` then reads the store's
cached registry metadata, which is older than the lockfile, and failed with
`No matching version found for oxc-parser@0.162.0` (knip's dependency, already
in the lockfile). The same install online changed only the overridden package's
lines in `pnpm-lock.yaml`.

**How to apply:** after an `overrides` change, install online, then check
`git diff --stat pnpm-lock.yaml` touched only the package you meant. Going back
to a committed lockfile (`git checkout -- pnpm-workspace.yaml pnpm-lock.yaml`)
installs `--frozen-lockfile --offline` fine again, since nothing re-resolves.
