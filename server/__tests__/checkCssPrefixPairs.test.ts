// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * `scripts/check-css-prefix-pairs.js` fires (MICA-510).
 *
 * It runs against the real build at the end of `build:nocheck`. What that cannot show is that
 * it would notice a build that dropped an unprefixed declaration, or that it refuses to pass
 * when it had nothing to look at; each case here builds a tree and runs the script as a child
 * process, because the contract is its exit code.
 */

const SCRIPT = resolve(__dirname, '../../scripts/check-css-prefix-pairs.js');

const roots: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'mica-css-pairs-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = `
/* a comment with backdrop-filter: nothing; in it */
.backdrop-blur-sm {
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
}
@media (min-width: 1px) {
  .nested {
    -webkit-user-select: none;
    user-select: none;
  }
}
.clamp { display: -webkit-box; -webkit-line-clamp: 2; }
.bg { background: url("data:image/png;base64,AAAA"); }
`;

/** A web build with one stylesheet, and a source stylesheet to derive the pairs from. */
const tree = (builtCss: string | null, source = SOURCE) => {
  const root = scratch();
  const dist = join(root, 'web');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  if (builtCss !== null) writeFileSync(join(dist, 'assets', 'index-abc.css'), builtCss);
  const src = join(root, 'source.css');
  writeFileSync(src, source);
  return { dist, src };
};

const check = (dist: string, src: string, env: Record<string, string> = {}) => {
  const run = spawnSync(process.execPath, [SCRIPT, dist, src], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
};

const GOOD =
  '.backdrop-blur-sm{backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}' +
  '@media (min-width:1px){.nested{user-select:none;-webkit-user-select:none}}';

describe('check-css-prefix-pairs', () => {
  it('passes a build that keeps every unprefixed form, in either order', () => {
    const { dist, src } = tree(GOOD);
    const { code, out } = check(dist, src);
    expect(out).toContain('2 prefixed pairs (backdrop-filter, user-select)');
    expect(code).toBe(0);
  });

  it('fails the lightningcss shape: only the prefixed form survived, and says so', () => {
    const { dist, src } = tree(
      '.backdrop-blur-sm{-webkit-backdrop-filter:blur(4px)}' +
        '@media (min-width:1px){.nested{user-select:none}}'
    );
    const { code, out } = check(dist, src);
    expect(code).toBe(1);
    expect(out).toContain('backdrop-filter: blur(4px)');
    expect(out).toContain('only the prefixed form is');
    expect(out).toContain('1 of 2 prefixed pairs');
    // user-select survived, so it is not blamed.
    expect(out).not.toContain('user-select: none');
  });

  it('holds the value too: the right property with a different blur is a failure', () => {
    const { dist, src } = tree(GOOD.replace('blur(4px);-webkit', 'blur(5px);-webkit'));
    expect(check(dist, src).code).toBe(1);
  });

  it('is not fooled by a prefixed property that has no unprefixed twin in its rule', () => {
    // `-webkit-line-clamp` is declared alone in the source, so it is no pair and no demand.
    const { dist, src } = tree(GOOD);
    expect(check(dist, src).out).not.toContain('line-clamp');
  });

  it('fails when the build directory does not exist', () => {
    const { src } = tree(GOOD);
    const { code, out } = check(join(scratch(), 'never-built'), src);
    expect(code).toBe(1);
    expect(out).toContain('does not exist');
  });

  it('fails when the build holds no CSS at all', () => {
    const { dist, src } = tree(null);
    const { code, out } = check(dist, src);
    expect(code).toBe(1);
    expect(out).toContain('no .css at all');
  });

  it('fails when a source stylesheet is missing', () => {
    const { dist } = tree(GOOD);
    const { code, out } = check(dist, join(scratch(), 'gone.css'));
    expect(code).toBe(1);
    expect(out).toContain('does not exist');
  });

  it('fails when the sources declare no pair, rather than passing vacuously', () => {
    const { dist, src } = tree(GOOD, '.a { color: red; }\n.b { -webkit-line-clamp: 2; }');
    const { code, out } = check(dist, src);
    expect(code).toBe(1);
    expect(out).toContain('every build would pass by finding nothing');
  });

  it('reads the build from MICA_BUILD_DIR/web when no directory is given', () => {
    const root = scratch();
    mkdirSync(join(root, 'web'), { recursive: true });
    writeFileSync(
      join(root, 'web', 'a.css'),
      '.backdrop-blur-sm{-webkit-backdrop-filter:blur(4px)}'
    );
    const src = join(scratch(), 's.css');
    writeFileSync(src, SOURCE);
    const run = spawnSync(process.execPath, [SCRIPT, join(root, 'web'), src], { encoding: 'utf8' });
    expect(run.status).toBe(1);
    // And with no dist argument it follows the env var to the same place.
    const viaEnv = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, MICA_BUILD_DIR: root }
    });
    expect(viaEnv.status).toBe(1);
    expect(`${viaEnv.stdout}${viaEnv.stderr}`).toContain(join(root, 'web'));
  });
});
