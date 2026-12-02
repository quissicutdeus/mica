// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

/**
 * No script in `web/` or `sdk/` says a bare `tsc` (MICA-487).
 *
 * Both packages carry `@typescript/native` (an alias for TypeScript 7.1 beta) beside
 * `typescript` 6. The alias ships its own `tsc` bin, which wins `node_modules/.bin/tsc`,
 * while `require('typescript')` still answers 6. So a bare `tsc` there changes compiler
 * without saying so, and passes. The script has to name the compiler by path.
 *
 * Delete this file once TypeScript 6 and the alias leave those packages;
 * `docs/typescript-split.md` ("what collapses the split") has that condition. Root's
 * `package.json` is not read: a bare `tsc` there is root's own TypeScript, on purpose.
 */

const ROOT = join(__dirname, '..', '..');
const PACKAGES = ['web', 'sdk'];
const ALIAS = '@typescript/native';

const INSTEAD =
  'use `node node_modules/typescript/bin/tsc` (TypeScript 6), or ' +
  '`node node_modules/@typescript/native/bin/tsc` if 7.1 is really meant';

/**
 * Whether a script runs the `tsc` that `.bin` resolves to. Any word that is exactly `tsc`
 * counts, wherever it sits, so that no list of separators and wrappers (`&&`, `|`,
 * `pnpm exec`, `cross-env`, a quoted `concurrently` command, `--then`) has to be complete.
 * The price is that a literal argument spelled `tsc` is refused too.
 */
const runsBareTsc = (script: string): boolean =>
  script.split(/[\s;&|()<>"'`=]+/).some((word) => word === 'tsc' || /(^|\/)\.bin\/tsc$/.test(word));

interface Manifest {
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
}

/** Throws on a missing or unparsable file, so nothing here can pass by reading nothing. */
const manifest = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')) as Manifest;

const hasAlias = (m: Manifest): boolean =>
  m.devDependencies?.[ALIAS] !== undefined || m.dependencies?.[ALIAS] !== undefined;

describe('the bare `tsc` matcher', () => {
  it.each([
    'tsc',
    'tsc -p tsconfig.node.json',
    'svelte-check && tsc -p tsconfig.node.json',
    'vite build || tsc',
    'echo one; tsc',
    'echo one;tsc --noEmit',
    'cat list | tsc',
    'pnpm tsc --noEmit',
    'pnpm exec tsc',
    'cross-env NODE_ENV=development tsc -b',
    'concurrently "vite" "tsc --watch"',
    "concurrently 'tsc -w'",
    'node scripts/build-addons.mjs --then tsc',
    '(tsc)',
    './node_modules/.bin/tsc -p tsconfig.node.json',
    'node_modules/.bin/tsc'
  ])('refuses %j', (script) => {
    expect(runsBareTsc(script)).toBe(true);
  });

  it.each([
    'node node_modules/typescript/bin/tsc -p tsconfig.node.json',
    'node node_modules/@typescript/native/bin/tsc --noEmit',
    'svelte-check --tsconfig ./tsconfig.json --fail-on-warnings --tsgo-experimental-api',
    'vite build --config tsconfig.node.json',
    'node scripts/tsc-report.mjs',
    'tscheck && vitsc'
  ])('allows %j', (script) => {
    expect(runsBareTsc(script)).toBe(false);
  });
});

describe('package scripts beside the TypeScript 7.1 alias', () => {
  it.each(PACKAGES)('%s/package.json has scripts, and none runs a bare `tsc`', (dir) => {
    const scripts = Object.entries(manifest(dir).scripts ?? {});
    expect(scripts.length, `${dir}/package.json has no scripts: nothing was checked`).not.toBe(0);

    const offenders = scripts
      .filter(([, command]) => runsBareTsc(command))
      .map(
        ([name, command]) =>
          `${dir}/package.json script "${name}" runs a bare \`tsc\`, which is TypeScript 7.1 ` +
          `here: ${JSON.stringify(command)}; ${INSTEAD}`
      );
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('reads exactly the workspace packages that carry the alias', () => {
    const workspace = parse(readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8')) as {
      packages: string[];
    };
    // A glob entry has no package.json at its literal path, and is refused rather than skipped.
    const missing = workspace.packages.filter(
      (dir) => !existsSync(join(ROOT, dir, 'package.json'))
    );
    expect(missing, 'workspace entries this test cannot read').toEqual([]);

    const carrying = workspace.packages.filter((dir) => hasAlias(manifest(dir)));
    expect(
      carrying.sort(),
      `the packages carrying ${ALIAS} changed: update PACKAGES, or delete this file if none does`
    ).toEqual([...PACKAGES].sort());
  });
});
