// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { shellOutDir } from '../web/scripts/addon-build.js';

/**
 * The built CSS keeps the unprefixed form of every property the SDK writes with a vendor
 * prefix beside it (MICA-510).
 *
 * `sdk/app-utilities.css` declares each `.backdrop-blur-*` as `backdrop-filter` and then
 * `-webkit-backdrop-filter`. Vite 8 runs the CSS through lightningcss for the chrome103
 * target, which treats the two as one property and keeps the one written last, so the build
 * carried only the `-webkit-` form, which Chromium does not honour: no blur rendered anywhere
 * in the phone, and `pnpm verify` was green throughout. What survives the minifier is a
 * property of the emitted file, not of the source, so this reads the file -- at the end of
 * `build:nocheck`, for the reason `check-license-banner.js` gives.
 *
 * Generic on purpose. A *pair* is a prefixed property (`-webkit-`, `-moz-`, `-ms-`, `-o-`)
 * and its unprefixed name declared in one rule of a source stylesheet. For each pair, and the
 * value it carries, the built CSS must hold the unprefixed declaration with that value.
 * Nothing here names `backdrop-filter`, so a second pair is held to the rule without an edit.
 * Values are compared with whitespace removed; a minifier that rewrites a value (a colour, a
 * `calc()`) fails the check by name, which is a prompt to read the output, not to loosen this.
 *
 * Absence is a failure, never a pass: no build directory, no CSS in it, a source stylesheet
 * that is missing, or no pair in any source -- the last because then the rule is vacuous and
 * every build passes by finding nothing. If the SDK stops writing prefixed pairs, drop this
 * check with them.
 *
 *   node scripts/check-css-prefix-pairs.js [dist] [source.css ...]
 *     dist    the web build; default is the build's own output dir, which honours
 *             MICA_BUILD_DIR (`$MICA_BUILD_DIR/web`), else dist/web
 *     source  the stylesheets that declare the pairs; default sdk/app-utilities.css and
 *             sdk/app.css
 */

const ROOT = resolve(import.meta.dirname, '..');
const PREFIX = /^-(?:webkit|moz|ms|o)-/;

const dist = resolve(process.argv[2] ?? shellOutDir(join(ROOT, 'web')));
const sources = (
  process.argv.length > 3
    ? process.argv.slice(3)
    : [join(ROOT, 'sdk', 'app-utilities.css'), join(ROOT, 'sdk', 'app.css')]
).map((file) => resolve(file));
const shown = (path) => relative(process.cwd(), path) || '.';

const fail = (message) => {
  console.error(`check-css-prefix-pairs: ${message}`);
  process.exit(1);
};

/**
 * Every rule's own declarations, nesting and at-rules included, as `[property, value]`
 * groups (one array per `{ }` block). Quotes and parentheses are skipped so a `;` inside
 * `url(data:...;base64,...)` does not split a declaration.
 */
const declarationGroups = (css) => {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const groups = [];
  const stack = [{ decls: [], cur: '' }];
  let quote = null;
  let parens = 0;
  const flush = (frame) => {
    const colon = frame.cur.indexOf(':');
    if (colon > 0) {
      frame.decls.push([
        frame.cur.slice(0, colon).trim().toLowerCase(),
        frame.cur
          .slice(colon + 1)
          .replace(/\s+/g, '')
          .toLowerCase()
      ]);
    }
    frame.cur = '';
  };
  for (const ch of text) {
    const frame = stack[stack.length - 1];
    if (quote) {
      frame.cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      frame.cur += ch;
    } else if (ch === '(') {
      parens++;
      frame.cur += ch;
    } else if (ch === ')') {
      parens = Math.max(0, parens - 1);
      frame.cur += ch;
    } else if (parens > 0) {
      frame.cur += ch;
    } else if (ch === '{') {
      frame.cur = ''; // what came before was the selector or at-rule prelude
      stack.push({ decls: [], cur: '' });
    } else if (ch === ';') {
      flush(frame);
    } else if (ch === '}') {
      flush(frame);
      if (stack.length > 1) {
        groups.push(stack.pop().decls);
        stack[stack.length - 1].cur = '';
      }
    } else {
      frame.cur += ch;
    }
  }
  return groups;
};

/** `unprefixed property` -> values, for every property a rule declares with and without a prefix. */
const pairsIn = (css) => {
  const pairs = new Map();
  for (const decls of declarationGroups(css)) {
    for (const [prop, value] of decls) {
      if (!PREFIX.test(prop)) continue;
      const bare = prop.replace(PREFIX, '');
      if (!decls.some(([other]) => other === bare)) continue;
      const values = pairs.get(bare) ?? new Set();
      values.add(value);
      pairs.set(bare, values);
    }
  }
  return pairs;
};

const cssFilesIn = (dir) => {
  let out = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out = out.concat(cssFilesIn(full));
    else if (entry.endsWith('.css')) out.push(full);
  }
  return out;
};

if (!existsSync(dist) || !statSync(dist).isDirectory()) {
  fail(`${shown(dist)} does not exist. This runs after the web build; no build is not a pass.`);
}
const built = cssFilesIn(dist);
if (built.length === 0) {
  fail(`${shown(dist)} holds no .css at all, so there is nothing to check the pairs against.`);
}

/** property -> value -> source file that declares the pair. */
const wanted = new Map();
for (const file of sources) {
  if (!existsSync(file)) fail(`${shown(file)} does not exist, so its pairs cannot be derived.`);
  for (const [prop, values] of pairsIn(readFileSync(file, 'utf8'))) {
    const byValue = wanted.get(prop) ?? new Map();
    for (const value of values) byValue.set(value, shown(file));
    wanted.set(prop, byValue);
  }
}
if (wanted.size === 0) {
  fail(
    `no source stylesheet (${sources.map(shown).join(', ')}) declares a vendor-prefixed ` +
      'property beside its unprefixed form, so every build would pass by finding nothing. ' +
      'If the SDK no longer writes such pairs, drop this check.'
  );
}

const unprefixed = new Map(); // property -> Set of values, over every built stylesheet
const prefixed = new Set();
for (const file of built) {
  for (const decls of declarationGroups(readFileSync(file, 'utf8'))) {
    for (const [prop, value] of decls) {
      if (PREFIX.test(prop)) prefixed.add(prop.replace(PREFIX, ''));
      else if (wanted.has(prop)) {
        const values = unprefixed.get(prop) ?? new Set();
        values.add(value);
        unprefixed.set(prop, values);
      }
    }
  }
}

const problems = [];
let checked = 0;
for (const [prop, byValue] of [...wanted].sort()) {
  for (const [value, source] of [...byValue].sort()) {
    checked++;
    if (unprefixed.get(prop)?.has(value)) continue;
    problems.push(
      `  ${prop}: ${value} (declared beside its prefixed form in ${source}) is not in the ` +
        `built CSS${prefixed.has(prop) ? ' -- only the prefixed form is' : ''}`
    );
  }
}

if (problems.length > 0) {
  fail(
    `${problems.length} of ${checked} prefixed pairs lost their unprefixed declaration in ` +
      `${built.map(shown).join(', ')}:\n${problems.join('\n')}\n\n` +
      'The CSS minifier (lightningcss, for the chrome103 target) keeps the last of a prefixed ' +
      'and unprefixed pair, so write the prefixed declaration first and the unprefixed one ' +
      'last in the source rule. If the value was rewritten rather than dropped, read the ' +
      'built file before changing this check.'
  );
}

console.log(
  `check-css-prefix-pairs: ${checked} prefixed pairs (${[...wanted.keys()].sort().join(', ')}) ` +
    `all keep their unprefixed form in ${built.length} built stylesheet(s).`
);
