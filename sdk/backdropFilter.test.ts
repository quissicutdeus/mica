// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { blankComments } from './checks/source.js';

/**
 * Every blur in the phone has to survive the build's minifier (MICA-510).
 *
 * Vite minifies CSS with lightningcss at the `chrome103` target. Given a rule that writes a
 * property both prefixed and unprefixed, it merges the pair into one declaration and keeps
 * whichever was written last. `app-utilities.css` wrote `backdrop-filter` first and
 * `-webkit-backdrop-filter` second, so the build shipped only the prefixed form, which
 * Chromium does not apply. Every `backdrop-blur*` class rendered nothing in game and in
 * the built preview, while the dev server, which does not minify, looked right.
 *
 * So this runs the real stylesheets through the real minifier, not a model of it.
 * lightningcss is Vite's own dependency rather than one of ours, so it is resolved through
 * Vite. If that ever stops resolving, the import throws and this suite fails; it does
 * not skip.
 */

const ROOT = join(__dirname, '..');
const webRequire = createRequire(join(ROOT, 'web', 'package.json'));
/** The one call this needs. Typed here because `lightningcss`'s own types resolve from
 * Vite's directory, not this one. */
interface LightningCss {
  transform(options: {
    filename: string;
    code: Uint8Array;
    minify: boolean;
    targets: Record<string, number>;
  }): { code: Uint8Array };
}
const lightningcss = createRequire(webRequire.resolve('vite'))('lightningcss') as LightningCss;

/** The `chrome103` in `web/vite.config.ts`'s `build.target`, as lightningcss spells it. */
const TARGETS = { chrome: 103 << 16 };

const minify = (code: string): string =>
  new TextDecoder().decode(
    lightningcss.transform({
      filename: 'app-utilities.css',
      code: new TextEncoder().encode(code),
      minify: true,
      targets: TARGETS
    }).code
  );

const read = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

/** The unprefixed declarations a minified rule body keeps, `property: value` each. */
const unprefixed = (body: string): Map<string, string> =>
  new Map(
    body
      .split(';')
      .map((d) => d.split(':'))
      .filter(([p]) => p && !p.startsWith('-'))
      .map(([p, ...v]) => [p.trim(), v.join(':').trim()])
  );

describe('backdrop blur after minification', () => {
  it('builds at the target this suite minifies for', () => {
    // If the build target moves, TARGETS above has to move with it.
    expect(read('../web/vite.config.ts')).toMatch(/target:\s*'chrome103'/);
  });

  const source = blankComments(read('app-utilities.css'));
  const blurs = [
    ...source.matchAll(/\.(backdrop-blur[\w-]*)\s*\{[^}]*?backdrop-filter:\s*(blur\(\d+px\))/g)
  ].map((m) => ({ name: m[1], blur: m[2] }));

  it('finds every blur size', () => {
    expect(blurs.map((b) => b.name).sort()).toEqual([
      'backdrop-blur',
      'backdrop-blur-2xl',
      'backdrop-blur-3xl',
      'backdrop-blur-lg',
      'backdrop-blur-md',
      'backdrop-blur-sm'
    ]);
  });

  const built = minify(read('app-utilities.css'));

  it.each(blurs)('.$name ships an unprefixed backdrop-filter: $blur', ({ name, blur }) => {
    const rule = new RegExp(`\\.${name}\\{([^}]*)\\}`).exec(built);
    expect(rule, `.${name} is in the minified stylesheet`).not.toBeNull();
    expect(unprefixed(rule?.[1] ?? '').get('backdrop-filter')).toBe(blur);
  });
});

describe('prefixed pairs after minification', () => {
  // The same trap for any property, in all three stylesheets: wherever a rule writes both
  // `-webkit-<p>` and `<p>`, the unprefixed one has to be what the minifier keeps.
  const pairs = ['app.css', 'app-utilities.css', 'app-reset.css'].flatMap((file) =>
    [...blankComments(read(file)).matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((m) => {
      const body = m[2];
      const props = [...body.matchAll(/(?:^|[;{\s])(-webkit-|-moz-)?([a-z-]+)\s*:/g)];
      const plain = new Set(props.filter((p) => !p[1]).map((p) => p[2]));
      return props
        .filter((p) => p[1] && plain.has(p[2]))
        .map((p) => ({ file, selector: m[1].trim(), property: p[2], body }));
    })
  );

  it('finds the pairs it judges', () => {
    // The six blurs at least; without them the check below passes over nothing.
    expect(pairs.filter((p) => p.property === 'backdrop-filter')).toHaveLength(6);
  });

  it.each(pairs)('$file $selector keeps unprefixed $property', ({ property, body }) => {
    const out = /\{([^}]*)\}/.exec(minify(`.probe{${body}}`))?.[1] ?? '';
    expect(unprefixed(out).has(property), `minified to: ${out}`).toBe(true);
  });
});
