// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { LICENSE_BANNER, licenseBanner } from '../../scripts/license-banner.js';

/**
 * Every bundle this repo emits carries its licence notice (MICA-192).
 *
 * Built output is the distribution case the licence cares most about, and it shipped with
 * nothing: a server owner handed `dist/` had no way to tell what the code was, who held the
 * copyright, under what terms, or where the source lived.
 *
 * This suite exists because the config was twice not the thing that mattered. Vite 8 bundles
 * rolldown, which silently ignores `build.rollupOptions.output.banner` — set it and 28
 * chunks are unchanged, with no warning anywhere. And a `generateBundle` hook at the normal
 * stage is overwritten by every post-stage hook that prepends to `chunk.code`: Vite's own
 * `__vite__mapDeps` prologue and the add-on config's CSS injector both do, so the banner
 * landed on line 3 of five files while looking perfect in the other twenty-nine.
 *
 * Only the emitted files answer the question, and they are checked by
 * `scripts/check-license-banner.js` at the end of the build rather than here: `verify` runs
 * `unit` *before* `build`, so a test reading `dist/` finds nothing in a clean checkout and
 * skips — silence that reads as a pass. What is left here is what can be asserted without a
 * build, and none of it can skip.
 */

const ROOT = resolve(__dirname, '../..');

describe('the licence banner on built output', () => {
  it('is a `/*!` comment, which is what a minifier keeps', () => {
    // `/*` is dropped by every minifier worth the name; `/*!` is the convention they honour.
    // Without this the banner survives only by whichever minify flags a build happens to
    // carry, which is not a property anyone would notice losing.
    expect(LICENSE_BANNER.startsWith('/*!')).toBe(true);
  });

  it('names the four things a reader of dist/ needs', () => {
    expect(LICENSE_BANNER).toContain('micaOS');
    expect(LICENSE_BANNER).toContain('Copyright (C)');
    expect(LICENSE_BANNER).toContain('AGPL-3.0-or-later');
    expect(LICENSE_BANNER).toContain('https://github.com/quissicutdeus/mica');
  });

  /**
   * The three builds that emit JavaScript, each of which had to be wired separately: esbuild
   * for the game client and server, and two Vite configs — the phone and the add-on bundles.
   * A fourth would be missed silently, so this names the ones that exist rather than trusting
   * that the list has not grown.
   */
  it.each([
    ['build/build-bundle.js', 'LICENSE_BANNER'],
    ['web/vite.config.ts', 'licenseBanner()'],
    ['web/vite.addon.config.ts', 'licenseBanner()']
  ])('%s applies it', (file, marker) => {
    expect(readFileSync(join(ROOT, file), 'utf8')).toContain(marker);
  });
});

/**
 * A banner is a line above the code, so a source map that is not shifted with it points every
 * frame one line too high (MICA-455). Decoded with a few lines of VLQ rather than a library,
 * because the repo carries no source-map reader at the root and a devDependency is a lockfile
 * change for a twelve-line loop. esbuild, already a root devDependency, makes the real map.
 */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const decodeVlq = (segment: string): number[] => {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const ch of segment) {
    const digit = B64.indexOf(ch);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    out.push(value & 1 ? -(value >> 1) : value >> 1);
    value = 0;
    shift = 0;
  }
  return out;
};

/** The 0-based source line the segment covering (line, column) maps to, or null if none does. */
const originalLine = (mappings: string, line: number, column: number): number | null => {
  let srcLine = 0;
  let found: number | null = null;
  mappings.split(';').forEach((generated, index) => {
    let col = 0;
    for (const segment of generated.split(',')) {
      if (segment === '') continue;
      const fields = decodeVlq(segment);
      col += fields[0];
      if (fields.length < 4) continue;
      srcLine += fields[2];
      if (index === line && col <= column) found = srcLine;
    }
  });
  return found;
};

const SOURCE = [
  'export const a = 1;',
  '',
  'export function f() {',
  '  return MARK(a);',
  '}',
  ''
].join('\n');

/** What the plugin sees: code and a map that esbuild really produced from SOURCE. */
const chunkFromSource = async () => {
  const { code, map } = await transform(SOURCE, {
    loader: 'js',
    sourcemap: 'external',
    sourcefile: 'in.js'
  });
  return { code, map };
};

const run = (bundle: Record<string, unknown>) => {
  const plugin = licenseBanner() as unknown as {
    generateBundle: { handler: (options: unknown, bundle: Record<string, unknown>) => void };
  };
  plugin.generateBundle.handler({}, bundle);
};

/** The 0-based source line the call to MARK maps back to, from emitted code and a map. */
const markSourceLine = (code: string, mappings: string): number | null => {
  const before = code.slice(0, code.indexOf('MARK')).split('\n');
  return originalLine(mappings, before.length - 1, before[before.length - 1].length);
};

describe('licenseBanner() and source maps', () => {
  it('the setup is honest: an unshifted map resolves MARK to its real line', async () => {
    const { code, map } = await chunkFromSource();
    // `return MARK(a);` is the fourth line of SOURCE, index 3. Without this, the assertions
    // below could pass against a decoder that always gives the same answer.
    expect(markSourceLine(code, JSON.parse(map).mappings)).toBe(3);
  });

  it('chunk.map is shifted by the banner, so MARK still maps to its real line', async () => {
    const { code, map } = await chunkFromSource();
    const chunk = { type: 'chunk', fileName: 'a.js', code, map: JSON.parse(map) };
    run({ 'a.js': chunk });

    expect(chunk.code.startsWith(`${LICENSE_BANNER}\n`)).toBe(true);
    expect(markSourceLine(chunk.code, chunk.map.mappings)).toBe(3);
  });

  it('the .map asset rolldown already wrote into the bundle is shifted too', async () => {
    // Rolldown serialises the map into an asset before generateBundle runs, and that asset is
    // what reaches disk: patching chunk.map alone left the emitted file one line off.
    const { code, map } = await chunkFromSource();
    const chunk = { type: 'chunk', fileName: 'a.js', code, map: JSON.parse(map) };
    const asset = { type: 'asset', fileName: 'a.js.map', source: map };
    run({ 'a.js': chunk, 'a.js.map': asset });

    const emitted = JSON.parse(asset.source);
    expect(markSourceLine(chunk.code, emitted.mappings)).toBe(3);
    expect(emitted.sources).toEqual(JSON.parse(map).sources);
  });

  it('shifts a map asset delivered as bytes as well as one delivered as a string', async () => {
    const { code, map } = await chunkFromSource();
    const chunk = { type: 'chunk', fileName: 'a.js', code, map: null };
    const asset = { type: 'asset', fileName: 'a.js.map', source: new TextEncoder().encode(map) };
    run({ 'a.js': chunk, 'a.js.map': asset });

    expect(markSourceLine(chunk.code, JSON.parse(String(asset.source)).mappings)).toBe(3);
  });

  it('a chunk with no map is bannered and nothing else is touched', async () => {
    const { code } = await chunkFromSource();
    const chunk = { type: 'chunk', fileName: 'a.js', code, map: null };
    const other = { type: 'asset', fileName: 'font.woff2', source: 'bytes' };
    run({ 'a.js': chunk, 'font.woff2': other });

    expect(chunk.code.startsWith(`${LICENSE_BANNER}\n`)).toBe(true);
    expect(other.source).toBe('bytes');
  });

  it('a chunk that already carries the banner is not shifted a second time', async () => {
    const { code, map } = await chunkFromSource();
    const chunk = { type: 'chunk', fileName: 'a.js', code, map: JSON.parse(map) };
    run({ 'a.js': chunk });
    const once = chunk.map.mappings;
    run({ 'a.js': chunk });

    expect(chunk.map.mappings).toBe(once);
    expect(chunk.code.split(LICENSE_BANNER).length).toBe(2);
  });
});
