# A Renovate package-name rule also holds every npm alias of that package

Found 2026-12-21 on MICA-493, moving TypeScript 7 to 7.1.2.

Renovate gives an npm alias (`"@typescript/native": "npm:typescript@…"`) the
depName of its key and the packageName of the real package. So
`matchPackageNames: ['typescript']` with `allowedVersions: '<7'`, written to
hold web/'s and sdk/'s TypeScript 6, held the `@typescript/native` alias below 7
too: it sat on 7.1.0-beta after 7.1.2 shipped, and Renovate's PR for root's
`typescript` (PR 508) never mentioned it. Nothing reports a dependency that a
rule silently holds. `matchDepNames: ['typescript']` holds the 6 and frees the
alias.

**Prove a rule change with a local dry run**, not by reading the docs. The image
the ansible repo's `renovate.yml` runs is already pulled on tatooine
(`ghcr.io/renovatebot/renovate:45.44.4`). Copy the package manifests and
`.forgejo/renovate.json5` into a scratch dir, keeping their paths, and give it a
global config of `platform: 'local'`, `dryRun: 'lookup'`,
`configFileNames: ['.forgejo/renovate.json5']`, `requireConfig: 'optional'`,
`onboarding: false`, `enabledManagers: ['npm']`. Mount the dir at `/usr/src/app`
with `--user 0` (rootless podman maps that to you, so the scratch files are
readable), `LOG_LEVEL=debug LOG_FORMAT=json`, and read the
`packageFiles with updates` entry: each dep's `updates` list is what a real run
would propose. About ten seconds a run.

Without a lockfile beside them, a range that only needs a lockfile bump (root's
`^7.0.2`) shows no update, so judge only exact pins and majors that way.

For syntax and option names alone, the same image has a validator: copy
`.forgejo/renovate.json5` to a scratch dir and run it with
`--network none --entrypoint renovate-config-validator`, the file mounted
read-only at `/usr/src/app` and passed by name. On 2026-12-21 it passed the real
file (exit 0) and failed a planted `allowedVersionz` (exit 1). Prettier's check
only proves the JSON5 parses, not that Renovate knows the option.

**How to apply:** before adding or changing any `packageRules` entry that names
a package with an alias in this repo (`typescript`, and anything `npm:` in a
`package.json`), run the dry run on both configs and compare.
