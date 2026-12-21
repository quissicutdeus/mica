// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

/**
 * The add-on template, built against `@mica/sdk` as `pnpm pack` publishes it (MICA-461).
 *
 * Nothing else in this repo resolves the SDK the way an add-on author does. `web/` aliases
 * `@mica/sdk` past the package's `exports` map, and `addonTemplate.test.ts` links
 * `node_modules/@mica/sdk` to this tree, which serves every file whether or not `files`
 * would publish it. So a broken `exports` entry, a subpath left out of the map, or a file
 * the `files` globs miss passes every suite and fails only for the author.
 *
 * This packs `sdk/` and `shared/` with `pnpm pack`, unpacks each tarball into a fresh copy
 * of `tools/addon-template/` as an install would lay it out (a real directory, no workspace
 * link, no alias), and builds the copy. Unpacking stands in for `pnpm install` because an
 * install fetches. The tarball's own runtime dependencies are linked to this repo's copies,
 * and the toolchain to `web/`'s, the same way `addonTemplate.test.ts` does it, so nothing
 * is fetched and the SDK's files come from the tarball alone.
 *
 * Every published subpath is reached from the copy:
 *
 * - `.`, `./app`, `./app.css` by the template's own production build, and `./dev` by its
 *   development build. Both builds also import `./app-utilities.css` and `./app-reset.css`
 *   by specifier, since `app.css` reaches them by relative path rather than through the map.
 * - `./core` by a separate probe build with a plain config, because the template's config
 *   refuses `@mica/sdk/core` by design.
 * - `./stylelint` by importing its default export in Node, as an author's stylelint does.
 *
 * And the template's own `pnpm test` runs in a further copy (MICA-398): its example test
 * mounts the screen with `mountAddon` from `./dev`, so the stand-in phone has to load from
 * the tarball under Vitest, TypeScript source in `node_modules` included.
 *
 * And every subpath is resolved in Node from the copy, and has to land in the unpacked
 * tarball, not in this tree. `SUBPATHS` is this file's own list. The packed `exports` map has
 * to match it exactly, so a dropped entry fails here, and so does a new one this file has
 * not been taught to reach.
 */

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE_DIR = path.join(ROOT, 'tools/addon-template');
const RUNNER = path.join(ROOT, 'web/src/lib/addonTemplateBuilds.mjs');

/** Every subpath `@mica/sdk` publishes, by how this file reaches it. */
const SUBPATHS = {
  '.': 'template build',
  './app': 'template build',
  './app.css': 'template build',
  './app-utilities.css': 'template build',
  './app-reset.css': 'template build',
  './dev': 'development build',
  './core': 'probe build',
  './stylelint': 'node import'
} as const;

/** The toolchain a build needs, linked from `web/` as `addonTemplate.test.ts` links it. */
const TOOLCHAIN = [
  'vite',
  'svelte',
  'postcss',
  'postcss-preset-env',
  'autoprefixer',
  '@sveltejs/vite-plugin-svelte',
  '@tsconfig/svelte',
  // The template's own `pnpm test` (MICA-398): `mountAddon` from `./dev`, under jsdom.
  'vitest',
  'jsdom'
];

/**
 * Every child runs uncoloured, and its output is stripped of escape codes anyway.
 *
 * CI's runner sets `FORCE_COLOR`, so a child vitest wrote `Tests` and `1 passed` with ANSI
 * codes between them and `/Tests\s+1 passed/` missed a run that had passed (CI run 1973).
 * Locally nothing forces colour, so it was green here. Both halves, because either alone
 * leaves a way back: a tool that ignores `NO_COLOR` still colours, and stripping alone
 * would leave the child's own behaviour depending on the runner's environment.
 */
const run = (
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ code: number; output: string }> =>
  new Promise((resolve) => {
    const { FORCE_COLOR: _forced, ...rest } = env;
    execFile(
      cmd,
      args,
      { cwd, env: { ...rest, NO_COLOR: '1' }, timeout: 170_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, output: stripVTControlCharacters(`${stdout}\n${stderr}`) });
      }
    );
  });

/** The environment a fresh `vite build` starts from: none of this runner's test settings. */
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k !== 'NODE_ENV' && !k.startsWith('VITEST'))
);

const made: string[] = [];
const temp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** `pnpm pack` of one workspace package, into `dest`; the tarball's path. */
async function pack(pkg: 'sdk' | 'shared', dest: string): Promise<string> {
  const before = new Set(fs.readdirSync(dest));
  const { code, output } = await run(
    'pnpm',
    ['pack', '--pack-destination', dest],
    path.join(ROOT, pkg)
  );
  if (code !== 0) throw new Error(`pnpm pack in ${pkg}/ failed (${code}):\n${output}`);
  const made = fs.readdirSync(dest).filter((f) => f.endsWith('.tgz') && !before.has(f));
  if (made.length !== 1) throw new Error(`pnpm pack in ${pkg}/ wrote ${made.length} tarballs`);
  return path.join(dest, made[0]);
}

/** A tarball unpacked to `at`, as an install would place it: `package/` stripped. */
async function unpack(tarball: string, at: string): Promise<void> {
  fs.mkdirSync(at, { recursive: true });
  const { code, output } = await run(
    'tar',
    ['-xzf', tarball, '-C', at, '--strip-components=1'],
    at
  );
  if (code !== 0) throw new Error(`could not unpack ${tarball} (${code}):\n${output}`);
}

/** Links `node_modules/<name>` under `dir` to `target`. */
const link = (dir: string, name: string, target: string): void => {
  const at = path.join(dir, 'node_modules', name);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(fs.realpathSync(target), at, 'dir');
};

/** A project directory whose `@mica/*` are the unpacked tarballs, and nothing of this tree. */
async function installPacked(dir: string, tarballs: { sdk: string; shared: string }) {
  const sdkAt = path.join(dir, 'node_modules/@mica/sdk');
  await unpack(tarballs.sdk, sdkAt);
  await unpack(tarballs.shared, path.join(dir, 'node_modules/@mica/shared'));

  const manifest = JSON.parse(fs.readFileSync(path.join(sdkAt, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (name === '@mica/shared') continue;
    const target = path.join(ROOT, 'sdk/node_modules', name);
    if (!fs.existsSync(target)) throw new Error(`the packed SDK depends on ${name}, not installed`);
    link(dir, name, target);
  }
  for (const name of TOOLCHAIN) link(dir, name, path.join(ROOT, 'web/node_modules', name));
}

/** A copy of the template, with `extra` files written over it. */
function copyTemplate(extra: Record<string, string>): string {
  const dir = temp('mica-packed-template-');
  fs.cpSync(TEMPLATE_DIR, dir, {
    recursive: true,
    filter: (src) =>
      !/^(node_modules|dist|dist-dev)(\/|\\|$)/.test(path.relative(TEMPLATE_DIR, src))
  });
  for (const [file, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

/** The two stylesheets `app.css` reaches by relative path, imported here by specifier. */
const withCssSubpaths = (): Record<string, string> => {
  const component = fs.readFileSync(path.join(TEMPLATE_DIR, 'src/index.svelte'), 'utf8');
  const wired = component.replace(
    '<script lang="ts">',
    `<script lang="ts">\n  import './subpaths';`
  );
  // Non-vacuity: the component's script tag moved and nothing was wired.
  if (wired === component) throw new Error('src/index.svelte has no <script lang="ts"> to wire');
  return {
    'src/subpaths.ts': `import '@mica/sdk/app-utilities.css';\nimport '@mica/sdk/app-reset.css';\n`,
    'src/index.svelte': wired
  };
};

/** A plain Vite library build of one file importing a name from `@mica/sdk/core`. */
const CORE_PROBE = {
  'vite.config.ts': [
    "import { defineConfig } from 'vite';",
    "import { svelte } from '@sveltejs/vite-plugin-svelte';",
    'export default defineConfig({',
    '  plugins: [svelte()],',
    "  build: { target: 'chrome103', lib: { entry: 'probe.ts', formats: ['es'], fileName: 'probe' } }",
    '});',
    ''
  ].join('\n'),
  'probe.ts': "import { useNuiBridge } from '@mica/sdk/core';\nconsole.log(useNuiBridge);\n",
  'package.json': '{ "name": "core-probe", "private": true, "type": "module" }\n'
};

describe('the add-on template, built from the packed SDK', () => {
  let exportsKeys: string[] = [];
  let tarballFiles: string[] = [];
  const builds: Record<string, { dir: string; code: number; output: string }> = {};
  let resolved: { code: number; output: string } = { code: -1, output: '' };
  let stylelintDir = '';
  let unitRun: { code: number; output: string } = { code: -1, output: '' };

  beforeAll(async () => {
    const packs = temp('mica-packs-');
    const tarballs = { sdk: await pack('sdk', packs), shared: await pack('shared', packs) };

    const listing = await run('tar', ['-tzf', tarballs.sdk], packs);
    if (listing.code !== 0) throw new Error(`could not list ${tarballs.sdk}`);
    tarballFiles = listing.output.split('\n').filter(Boolean);

    const production = copyTemplate(withCssSubpaths());
    const development = copyTemplate(withCssSubpaths());
    const unit = copyTemplate({});
    const probe = temp('mica-packed-core-probe-');
    for (const [file, text] of Object.entries(CORE_PROBE)) {
      fs.writeFileSync(path.join(probe, file), text);
    }
    for (const dir of [production, development, probe, unit]) await installPacked(dir, tarballs);
    stylelintDir = production;

    const sdkJson = JSON.parse(
      fs.readFileSync(path.join(production, 'node_modules/@mica/sdk/package.json'), 'utf8')
    ) as { exports: Record<string, string> };
    exportsKeys = Object.keys(sdkJson.exports).sort();

    // Every subpath through Node's own resolver, from the copy, then each one's real path.
    resolved = await run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import fs from 'node:fs';",
          "import { fileURLToPath } from 'node:url';",
          `const subpaths = ${JSON.stringify(Object.keys(SUBPATHS))};`,
          'const out = {};',
          'for (const s of subpaths) {',
          "  const spec = s === '.' ? '@mica/sdk' : '@mica/sdk/' + s.slice(2);",
          '  try {',
          '    const file = fileURLToPath(import.meta.resolve(spec));',
          '    out[s] = fs.existsSync(file) ? fs.realpathSync(file) : `missing: ${file}`;',
          '  } catch (e) { out[s] = `unresolved: ${e.message}`; }',
          '}',
          "const lint = await import('@mica/sdk/stylelint');",
          'out.stylelintRules = Object.keys(lint.default?.rules ?? {}).length;',
          'console.log(JSON.stringify(out));'
        ].join('\n')
      ],
      stylelintDir,
      cleanEnv
    );

    const io = temp('mica-packed-builds-');
    const jobs = [
      { name: 'production', dir: production, mode: 'production', build: {} },
      { name: 'development', dir: development, mode: 'development', build: {} },
      { name: 'core probe', dir: probe, mode: 'production', build: {} }
    ];
    const [jobsFile, resultsFile] = [path.join(io, 'jobs.json'), path.join(io, 'results.json')];
    fs.writeFileSync(jobsFile, JSON.stringify(jobs));
    // The template's `test` script is `vitest run`; its binary is called directly, as
    // `pnpm test` would, alongside the builds.
    const [runner, tested] = await Promise.all([
      run(process.execPath, [RUNNER, jobsFile, resultsFile], io, cleanEnv),
      run(
        process.execPath,
        [path.join(unit, 'node_modules/vitest/vitest.mjs'), 'run'],
        unit,
        cleanEnv
      )
    ]);
    unitRun = tested;
    // The runner answers every build or none: a crash of its own is not a build's verdict.
    if (runner.code !== 0 || !fs.existsSync(resultsFile)) {
      throw new Error(`the build runner failed (${runner.code}):\n${runner.output}`);
    }
    const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8')) as Record<
      string,
      { code: number; output: string }
    >;
    for (const job of jobs) builds[job.name] = { dir: job.dir, ...results[job.name] };
  }, 180_000);

  it('publishes exactly the subpaths this file reaches', () => {
    expect(exportsKeys).toEqual(Object.keys(SUBPATHS).sort());
  });

  it('ships source and no suites', () => {
    expect(tarballFiles.length).toBeGreaterThan(100);
    expect(tarballFiles.filter((f) => f.endsWith('.test.ts'))).toEqual([]);
  });

  it('resolves every subpath to a file in the tarball, not in this tree', () => {
    expect(resolved.code, resolved.output).toBe(0);
    const out = JSON.parse(resolved.output.trim().split('\n').pop() ?? '{}') as Record<
      string,
      string | number
    >;
    const sdkAt = fs.realpathSync(path.join(stylelintDir, 'node_modules/@mica/sdk'));
    for (const subpath of Object.keys(SUBPATHS)) {
      expect(String(out[subpath]), subpath).toMatch(
        new RegExp(`^${sdkAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`)
      );
    }
    // `./stylelint` is imported, not only found: its config has to load in Node.
    expect(out.stylelintRules, 'rules in @mica/sdk/stylelint').toBeGreaterThan(0);
  });

  it.each(['production', 'development', 'core probe'])('builds the %s copy', (name) => {
    expect(builds[name].code, builds[name].output).toBe(0);
  });

  it("passes the template's own `pnpm test`", () => {
    expect(unitRun.code, unitRun.output).toBe(0);
    // Non-vacuity: a run that found no test file exits 0 only with `passWithNoTests`, but say
    // what ran rather than lean on that.
    expect(unitRun.output, unitRun.output).toMatch(/Tests\s+1 passed/);
  });

  it('bundles the add-on and the stylesheets it imported', () => {
    for (const [name, folder] of [
      ['production', 'dist'],
      ['development', 'dist-dev']
    ] as const) {
      const out = path.join(builds[name].dir, folder);
      const js = fs.readdirSync(out).filter((f) => f.endsWith('.js'));
      expect(js, `${name}: one bundle in ${folder}/`).toHaveLength(1);
      const bundle = fs.readFileSync(path.join(out, js[0]), 'utf8');
      expect(bundle.length, name).toBeGreaterThan(10_000);
      // A utility only app-utilities.css defines, inlined into the bundle's CSS.
      expect(bundle, `${name}: app-utilities.css inlined`).toContain('.backdrop-blur-sm');
    }
  });
});
