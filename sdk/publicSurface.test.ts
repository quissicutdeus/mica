// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment jsdom
/**
 * MICA-172: which facet set this file's subject resolves against. The in-process set
 * now lives in `web/src/host/`, outside the SDK, and `sdk/index.ts` no longer pulls it in
 * on a test's behalf — a package cannot import its consumer. A test file is its own entry
 * point, so it says which side it stands in for: in-process, standing in for the shell.
 */
import '../web/src/host/registerFacets';
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import * as sdkIndex from './index';
import * as sdkAddon from './addon';
import * as sdkApp from './app';
import * as sdkCore from './core';
import * as sdkDev from './dev';
import { SDK_CONTRACT_VERSION } from './version';
// MICA-398: the runtime list `calls` records, exported from the module only and published
// under no subpath, so this import reaches nothing an add-on can.
import { RECORDED_HOOKS } from './host/iframe/mountAddon';

/**
 * The SDK's public surface, frozen — so a change that breaks a published add-on cannot
 * ship without somebody saying so (MICA-125).
 *
 * ## The incident this exists for
 *
 * On 2026-08-28 `sdk/ui/ReactionBar.svelte` went from `counts` / `mine` / `onreact` /
 * `onunreact` to `summary` / `ontoggle`. Every in-tree call site was updated in the same
 * commit, so `typecheck`, `test:unit` and `test:e2e` were all green — and every published
 * `core: false` add-on that drew a reaction row was broken, silently, with the CHANGELOG
 * saying "Action required: None". An audit found it. No check could have.
 *
 * The important detail is that **`ReactionBar` was exported before and after**. A gate
 * that diffs export *names* would have watched that break go past — and so would it have
 * for the other two silent breaks of the same fortnight: `Screen`'s layout contract, and
 * `'sound'` disappearing from `ALL_PERMISSIONS` while the array kept its name. Of the
 * eleven breaking SDK changes in this project's life, a name-level snapshot would have
 * caught six, and none of the three most recent.
 *
 * So this file captures eight things, and only the first two are lists of names:
 *
 *   1. the exported **values** of each entry point an app can actually call, read by
 *      importing the real modules,
 *   2. the exported **types** of each entry point, which compile to nothing and so are
 *      invisible to that import — read from the typechecker instead (MICA-182),
 *   3. the **props** of every exported Svelte component,
 *   4. the **members** of every exported string vocabulary (`ALL_PERMISSIONS`),
 *   5. the **members of the object every exported hook returns** (MICA-188), read off the
 *      hook's call signature through the same typechecker,
 *   6. the **fields of every exported object type and the members of every exported
 *      literal union** (MICA-185), read off the declared type through the same
 *      typechecker,
 *   7. **parity between `index.ts` and `addon.ts`** — the two files `@mica/sdk`
 *      resolves to depending on who is building. See that section for why, and
 *   8. the **signature of every published function and hook** (MICA-460) — parameters,
 *      return type and overloads, as the same typechecker prints them. Unlike the arms
 *      above it fails on any change, widenings included; `BASELINE_SIGNATURES` says why.
 *
 * The first two are deliberately two arms and not one, because they answer different
 * questions. `import * as sdk from './index'` proves a name **exists at runtime** — a
 * barrel that throws on load, or an `export *` that resolves to nothing, fails there and
 * nowhere else. `checker.getExportsOfModule` proves a name **resolves for the typechecker**
 * — which is the only thing an `export type` has ever done. Neither subsumes the other, and
 * the gate asserts the two agree on the value half rather than assuming it.
 *
 * ## What counts as breaking
 *
 * Eight things fail this gate, and every one of them breaks code that already exists:
 *
 *   - an export in the baseline that is gone,
 *   - a type-only export in the baseline that is gone (a **rename** is exactly this: the
 *     old name removed, the new one an addition that passes),
 *   - a prop in the baseline that is gone (a **rename** shows up as exactly this),
 *   - a prop that had a default and no longer does — a call site that omitted it now
 *     gets `undefined` where it used to get a value,
 *   - a member dropped from an exported vocabulary,
 *   - a member dropped from what an exported hook returns — `useTheme()` going from
 *     `{ theme, setTheme }` to `{ theme }` moves no name, no type and no prop, and breaks
 *     every add-on that destructured it (MICA-127),
 *   - a field dropped from a published object type, or a member dropped from a published
 *     literal union — `AppTile.fg` becoming `AppTile.glyph`, or `'unordered'` leaving
 *     `AppUpdateKind`, keeps the type's name on the entry point and breaks every add-on
 *     that wrote the old one (MICA-185), and
 *   - a name that crosses one of the two `@mica/sdk` barrels and not the other,
 *     without being declared as a deliberate difference.
 *
 * **Additions pass, deliberately.** A new icon, a new hook, a new optional prop, a new
 * permission breaks nobody, and `icons.ts` / `kit/index.ts` / `host/index.ts` are
 * generated by `scripts/generate-barrels.js` — adding a file to a directory grows the
 * surface on its own. A gate that demanded a version bump for a new icon would be routed
 * around inside a week, and a gate somebody has switched off is a silent failure with
 * extra steps. The consequence is worth stating: a surface can still *widen* by `git add`
 * with nobody deciding it should be public. That is a review question, not a build one.
 *
 * ## What this cannot see, said plainly
 *
 * - **A layout or behavioural contract.** The two `Screen` changes of 2026-08 gave the
 *   content box a definite height and then took ownership of the app viewport. Neither
 *   touched a single export or prop, and both broke any add-on whose child used `h-full`
 *   or a bare `flex-1` — legal the day before. `utilityClasses.test.ts` enforces the new
 *   rule against **in-tree apps only**. No export list, no prop signature and no `.d.ts`
 *   would show this, and nothing in this file tries to. It is the largest gap and it is
 *   deliberate.
 * - **A prop's type.** `size: string` narrowing to `size: 'sm' | 'lg'`, or `number`
 *   becoming `string`, is a break this file is blind to. It reads names and defaults.
 * - **A prop that is newly required.** Optionality is read from whether the destructure
 *   supplies a default, because the three annotation shapes in this tree
 *   (`interface Props`, `$props<{...}>()`, an inline `: { class?: string }`) and
 *   `Button`'s `interface Props extends HTMLButtonAttributes` cannot all be read the same
 *   way. Optional-with-no-default is normal here (`Screen`'s `onback`), so treating a new
 *   no-default prop as required would fire on changes that break nothing. Rather than cry
 *   wolf, this gate does not see it.
 * - **A type's shape beyond its names.** MICA-182 closed the hole where an exported type
 *   could be renamed or deleted outright with every gate green, at the level of names;
 *   MICA-185 closed it one level down, at the level of a type's field names and a union's
 *   members (`BASELINE_TYPE_SHAPES`). What that arm still does not read, said plainly: a
 *   field's **type text** (`bg: string` becoming `bg: TileClass`) and the shape of anything
 *   that is not an object or a literal union — a function type like `PageReader`, an index
 *   signature like `M3Tokens`. Each is a real break this file is blind to, and each is
 *   deferred rather than forgotten. A field's optionality is compared, both ways, since
 *   MICA-434.
 * - **Behaviour behind a name that did not move.** A prop keeping its name and meaning
 *   something else is invisible here and always will be.
 * - **`@mica/sdk/testing`.** Test-only, aliased for this repo's own suites and not for
 *   an add-on's bundle (`vite.addon.config.ts` does not map it), so it is not a contract
 *   with anybody outside this tree.
 *
 * A last one that is not a blind spot but is worth knowing: `defineApp` types
 * `manifest.permissions` as `AppPermission[]` and never validates it against
 * `ALL_PERMISSIONS` at runtime. That is why arm 4 exists — a shrinking vocabulary has no
 * runtime signal of its own.
 *
 * Nothing here reads git — no parent commit, no merge base, no `git status`. Those answer
 * differently on a shallow CI clone, on a clean tree and mid-rebase, so a gate built on
 * one is a gate that only runs in one place. The inputs are the live modules, the two
 * barrel sources and the frozen lists below, so a local run and a CI run see the same
 * thing or both fail.
 */

/**
 * What `BASELINE_EXPORTS` and `BASELINE_PROPS` below were captured at.
 *
 * The pin itself — `SDK_CONTRACT_VERSION` — is imported from `sdk/version.ts` above, and
 * this literal is what it is checked against. **They must stay equal**, which is the whole
 * mechanism: landing a break means bumping the exported constant, on the owner's explicit
 * word only (see `version.test.ts`), *and* re-freezing the baselines here in the same
 * commit, so the break is a deliberate, reviewable line in a diff rather than a silence.
 *
 * This half stays a literal in this file on purpose. It is not a second copy of the pin —
 * it is the record of what the lists underneath it were captured at, and importing it too
 * would make `has a baseline frozen at the version it is pinned to` compare a value with
 * itself and pass forever. One number is authored where an add-on can read it; the other
 * sits next to the frozen data it describes, which is what lets them disagree at all.
 *
 * The pin used to live here as well, and MICA-173 moved it: this file said outright that
 * "an add-on author cannot import this number", which made the one number in the tree with
 * real compatibility meaning unreadable by the only people who needed it. `sdk/version.ts`
 * is where it went, for the reasons written there — briefly, `MICA_VERSION` is a CalVer
 * build stamp that moves on every push, and `package.json`'s `1.0.0` is read by no code.
 */
const BASELINE_VERSION = '1';

const SDK_DIR = __dirname;

/**
 * The entry points an app can name, and what each resolves to.
 *
 * `@mica/sdk` appears twice on purpose. In-process it is `index.ts`; inside a
 * `core: false` add-on's own bundle `vite.addon.config.ts` redirects it to `addon.ts`,
 * which is a **different and smaller** list. The add-on one is the contract that matters
 * for MICA-125 — it is what a published add-on actually compiled against — and the two
 * have already drifted once (`fade`/`fly` were on `index.ts` and missing from `addon.ts`
 * until Notes reached for them).
 */
const ENTRY_POINTS: Record<string, Record<string, unknown>> = {
  '@mica/sdk': sdkIndex,
  '@mica/sdk (add-on bundle)': sdkAddon,
  '@mica/sdk/app': sdkApp,
  '@mica/sdk/core': sdkCore,
  /**
   * MICA-311: the add-on dev loop's in-frame service mock. Published so the template's dev
   * entry can reach it, and kept off every barrel so a shipped bundle cannot — the template's
   * build refuses this subpath outside development.
   */
  '@mica/sdk/dev': sdkDev
};

/**
 * The same entry points as files on disk, for the arm that asks the compiler rather
 * than the module loader. Kept beside `ENTRY_POINTS` rather than folded into it because the
 * two are read by different machinery; `asked the typechecker about every entry point`
 * below asserts they name the same ones, so one cannot quietly lose an entry the other has.
 */
const ENTRY_FILES: Record<string, string> = {
  '@mica/sdk': 'index.ts',
  '@mica/sdk (add-on bundle)': 'addon.ts',
  '@mica/sdk/app': 'app.ts',
  '@mica/sdk/core': 'core.ts',
  '@mica/sdk/dev': 'dev.ts'
};

/** Barrels that re-export a `.svelte` default, and so decide which components are public. */
const COMPONENT_BARRELS = ['components.ts', 'icons.ts', 'core.ts'];

// ---------------------------------------------------------------------------
// Reading the live surface
// ---------------------------------------------------------------------------

/** The runtime export names of one entry point, sorted. */
const exportNames = (module: Record<string, unknown>): string[] =>
  Object.keys(module)
    .filter((name) => name !== 'default' && name !== '__esModule')
    .sort();

/**
 * Every exported component, mapped to the `.svelte` file behind it.
 *
 * Read from the barrel source rather than from the runtime module, because a compiled
 * Svelte 5 component is a plain function and is indistinguishable at runtime from the
 * dozens of exported hooks beside it. The barrels state the mapping outright, and
 * `every exported component is reachable from an entry point` below cross-checks the two
 * lists against each other so this parse cannot quietly go blind.
 */
const publicComponents = (): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const barrel of COMPONENT_BARRELS) {
    const source = readFileSync(join(SDK_DIR, barrel), 'utf8');
    for (const m of source.matchAll(
      /^\s*export\s+\{\s*default\s+as\s+(\w+)\s*\}\s*from\s+'([^']+\.svelte)'/gm
    )) {
      found[m[1]] = join(SDK_DIR, m[2]);
    }
  }
  return found;
};

/** The contents of every `<script>` block in a Svelte file, run together. */
const scriptOf = (source: string): string =>
  [...source.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

/**
 * TypeScript with its comments removed, strings left intact.
 *
 * Needed before any brace matching: a JSDoc block above the destructure is full of braces
 * and a `//` in a default string value would otherwise eat the rest of the line.
 */
const stripComments = (source: string): string => {
  let out = '';
  let mode: 'code' | 'line' | 'block' | "'" | '"' | '`' = 'code';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const two = source.slice(i, i + 2);
    if (mode === 'code') {
      if (two === '//') {
        mode = 'line';
        i++;
        continue;
      }
      if (two === '/*') {
        mode = 'block';
        i++;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') mode = c;
      out += c;
      continue;
    }
    if (mode === 'line') {
      if (c === '\n') {
        mode = 'code';
        out += '\n';
      }
      continue;
    }
    if (mode === 'block') {
      if (two === '*/') {
        mode = 'code';
        i++;
      }
      continue;
    }
    out += c;
    if (c === '\\') {
      out += source[i + 1] ?? '';
      i++;
      continue;
    }
    if (c === mode) mode = 'code';
  }
  return out;
};

/**
 * The text inside the `let { ... } = $props()` destructure, or `null` if there is none.
 *
 * Read **forward from the declaration**, not backward from `$props`. MICA-395: walking left
 * from the `=` and balancing braces found the nearest `}`, which in the inline form
 * `let { a, b }: { a: string; b?: number } = $props()` closes the *type literal*. The type's
 * members end in `;`, not `,`, so the whole literal read as one entry and the baseline froze
 * its first name alone — `MessageBar` sat at `['value']` with every other prop pinned by
 * nothing.
 *
 * So: the last `let {`/`const {` before `= $props`, balanced forward to its own `}`, and then
 * the text between that `}` and the `=` must be nothing (`let { a } = $props<{ a: string }>()`)
 * or an annotation (`let { a }: Props = $props()`, or the inline literal). Anything else —
 * a `let {` that belongs to some earlier statement — is `null`, which the guard below fails
 * on, rather than whatever the nearest braces happen to hold.
 */
const propsDestructure = (script: string): string | null => {
  const call = /=\s*\$props\s*[<(]/.exec(script);
  if (!call) return null;

  const declarations = [...script.slice(0, call.index).matchAll(/\b(?:let|const)\s*\{/g)];
  const declaration = declarations[declarations.length - 1];
  if (!declaration) return null;
  const open = declaration.index + declaration[0].length - 1;

  let depth = 0;
  let quote: string | null = null;
  let close = -1;
  for (let i = open; i < call.index; i++) {
    const c = script[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return null;

  const between = script.slice(close + 1, call.index).trim();
  if (between !== '' && !between.startsWith(':')) return null;
  return script.slice(open + 1, close);
};

/** Split on commas that are not inside brackets or a string. */
const splitTopLevel = (body: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  let quote: string | null = null;

  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      current += c;
      if (c === '\\') {
        current += body[i + 1] ?? '';
        i++;
      } else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      current += c;
      continue;
    }
    if ('([{<'.includes(c) && c !== '<') depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
};

/**
 * One destructured prop, encoded for the baseline: `name` when the component requires the
 * caller to supply it, `name?` when the destructure supplies a default, and `...` for a
 * rest element (dropping which stops arbitrary attributes being forwarded).
 *
 * The name is the **public** one — `class: className = ''` is `class?`, because `class` is
 * what a caller writes and `className` is a local variable nobody outside can see.
 */
/** Where an entry's default starts — its top-level `=`, not `==`, `=>`, `<=` — or -1. */
const defaultAt = (entry: string): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (
      c === '=' &&
      depth === 0 &&
      entry[i + 1] !== '=' &&
      entry[i + 1] !== '>' &&
      !['=', '!', '<', '>'].includes(entry[i - 1])
    ) {
      return i;
    }
  }
  return -1;
};

const encodeProp = (entry: string): string => {
  if (entry.startsWith('...')) return '...';

  const split = defaultAt(entry);
  const head = (split === -1 ? entry : entry.slice(0, split)).trim();
  const name = head
    .split(':')[0]
    .trim()
    .replace(/^['"]|['"]$/g, '');
  return split === -1 ? name : `${name}?`;
};

/**
 * Whether `entry` is something a destructure can hold: `name`, `'name'`, `name: local`, any of
 * those with `= default`, or `...rest`. MICA-395: a type member (`a: string;`) or a whole type
 * literal is not, and a parse that produced one has read the wrong braces.
 */
const isDestructureEntry = (entry: string): boolean => {
  const split = defaultAt(entry);
  const head = (split === -1 ? entry : entry.slice(0, split)).trim();
  return /^(?:\.\.\.[A-Za-z_$][\w$]*|(?:[A-Za-z_$][\w$]*|'[^']+'|"[^"]+")(?:\s*:\s*[A-Za-z_$][\w$]*)?)$/.test(
    head
  );
};

/**
 * A component's props, sorted, or `null` when the file declares `$props` and this parser
 * could not read it. `null` is a failure, not an empty answer — see the guard below.
 */
const propsOfSource = (source: string): string[] | null => {
  const script = stripComments(scriptOf(source));
  if (!/\$props\s*[<(]/.test(script)) return [];

  const body = propsDestructure(script);
  if (body === null) return null;
  const entries = splitTopLevel(body);
  // All or nothing (MICA-395): one entry that is not a destructure entry means the braces
  // were the wrong ones, and a partial row frozen into the baseline pins nothing it omits.
  if (!entries.every(isDestructureEntry)) return null;
  return entries.map(encodeProp).sort();
};

const propsOf = (file: string): string[] | null => propsOfSource(readFileSync(file, 'utf8'));

/** Every exported component's props, keyed by the name a caller imports. */
const liveProps = (): Record<string, string[] | null> => {
  const out: Record<string, string[] | null> = {};
  for (const [name, file] of Object.entries(publicComponents())) out[name] = propsOf(file);
  return out;
};

const liveExports = (): Record<string, string[]> =>
  Object.fromEntries(Object.entries(ENTRY_POINTS).map(([id, mod]) => [id, exportNames(mod)]));

// ---------------------------------------------------------------------------
// Reading the surface the *typechecker* publishes
// ---------------------------------------------------------------------------

/**
 * MICA-182. Everything above reads the SDK by importing it, and an import can only ever
 * see what exists at runtime.
 *
 * `export type { Host }` compiles to nothing. It is not a property of the namespace object
 * an `import *` produces, so it was never in `BASELINE_EXPORTS`, and nothing in this file
 * ever saw it. Measured on `b22f3dd`: the compiler reports 244 exports on `index.ts` and
 * 239 on `addon.ts` where the import reports 181 and 177 — **63 and 62 published names that
 * could be renamed or deleted outright with every gate in this repo green.** The parity
 * block below did read types, but only as a *difference* between the two barrels, so a type
 * deleted from both crossed nothing and reported nothing.
 *
 * That is the same class of silence as MICA-125 itself: an add-on that writes
 * `import type { Note } from '@mica/sdk'` is as broken by that name disappearing as one
 * that calls a deleted hook, and nothing in this tree ever compiles a real add-on against
 * the published contract to find out.
 *
 * So this arm asks the compiler the question the module loader cannot answer, over the same
 * entry points, and freezes the answer in `BASELINE_TYPE_EXPORTS`. It is **additional**
 * to the runtime arm rather than a replacement for it — see the header for why neither
 * subsumes the other.
 */

/**
 * TypeScript 6, reached under an alias.
 *
 * Root's bare `typescript` is 7.1, whose main export is only a version string; its API lives
 * under subpaths (`typescript/sync`, `typescript/ast`) and has no `ts.createProgram`. Root
 * therefore installs 6.0.3 a second time under the name `typescript-ast-parser`, for tooling
 * that has to ask the compiler a question rather than run it. `scripts/check-sdk-partition.js`
 * reaches it exactly this way and is the in-repo precedent.
 *
 * Resolved from the **repo root**, where the alias is a declared devDependency, rather than
 * from `sdk/`, where it would resolve only by pnpm's hoisting. `package.json` is named
 * because `createRequire` wants a path to resolve from and that one is certain to exist.
 *
 * Left untyped on purpose: `typeof import('typescript')` would drag TypeScript's own
 * multi-megabyte declaration file into `svelte-check`'s program for the sake of one local.
 * The SDK's eslint config already turns the `no-unsafe-*` family off for test files, for
 * exactly this shape.
 */
const ts = createRequire(join(SDK_DIR, '..', 'package.json'))('typescript-ast-parser');

/** What one entry point exports, split by whether the name survives compilation. */
interface TypedEntry {
  /** Exports with a runtime value. Asserted below to equal what an `import *` sees. */
  values: string[];
  /** Exports that are types and nothing else — the names this arm exists for. */
  types: string[];
  /**
   * MICA-188. Every exported hook, and the members of the object it returns.
   *
   * A hook whose return type has no properties to read — `useTimer` returning `void`, a
   * hook returning a bare function — is absent from this map rather than present with an
   * empty list, so "nothing to freeze" and "the shape went blind" stay distinguishable.
   */
  hooks: Record<string, string[]>;
  /**
   * MICA-400. Every exported `create*` factory, and the members of the object it returns —
   * on the same terms as `hooks`, absent rather than empty when there is nothing to read.
   */
  factories: Record<string, string[]>;
  /**
   * MICA-185. Every type-only export whose shape can be enumerated, and that shape — the
   * fields of an object type, or the members of a literal union — in the encoding
   * `shapeMembers` describes.
   *
   * A type with nothing to enumerate — a function type (`PageReader`), an index signature
   * (`M3Tokens`), a union of non-literals — is absent rather than present with an empty
   * list, on the same terms as `hooks`: "nothing to freeze" and "the shape went blind" stay
   * distinguishable.
   */
  shapes: Record<string, string[]>;
  /**
   * MICA-398. For each published object type, each method whose first parameter is a union of
   * string literals, keyed `Type.method` — `MountedAddon.calls`'s hook names. `shapes` reads
   * field names and stops, so a name dropped from such a parameter, which refuses every
   * caller that passed it, would otherwise move nothing.
   */
  parameterUnions: Record<string, string[]>;
  /**
   * MICA-460. Every exported value with a call signature that is not a component, and its
   * signatures as `callSignatures` prints them — hooks and plain functions alike, `const`
   * arrows (`isBrowser`, `fade`) as much as declarations. `null` marks one that is callable
   * and would not print back as a type, so "unreadable" stays distinguishable from "not a
   * function".
   */
  signatures: Record<string, string[] | null>;
  /** The values left out of `signatures` for being components; held to the barrel parse. */
  components: string[];
}

/**
 * MICA-185. The shape of one published type, or `null` when there is nothing to freeze.
 *
 * ## Why this arm exists when `typecheck` is green
 *
 * Renaming `AppTile.fg` or `CrudEvents.remove` fails `pnpm typecheck` today — but only
 * because the phone's own code happens to consume those fields. That is not a gate, it is a
 * coincidence: seven published type names (`AppKeybindInput`, `AppManifestInput`,
 * `AppTile`, `AppUpdateKind`, `CrudEvents`, `PageReader`, `PagedListOptions`) are consumed by
 * nothing in this tree, so a rename on any of them typechecks clean, and *every* exported
 * type is in that position relative to an add-on whose source this repo cannot see. Green
 * `typecheck` says the shell still compiles against the SDK; it says nothing about a bundle
 * that compiled against last week's. Widening `AppUpdateKind` is silent everywhere, even
 * in-tree. So the shape is read here, off the same program, and frozen.
 *
 * ## The encoding
 *
 * Read off the **declared** type through the checker, so a generic interface
 * (`PagedListOptions<T>`) is read with its parameter unresolved rather than instantiated,
 * and an alias (`AppManifestInput`, an `Omit<...> & {...}`) is read as what it resolves to
 * rather than as the text it was written in — which is what an add-on sees too.
 *
 * - An **object type** yields its property names, `name` or `name?`, exactly as
 *   `BASELINE_PROPS` and `BASELINE_HOOK_RETURNS` spell them. A union of object types yields
 *   the properties common to every branch, the conservative answer `returnMembers` gives
 *   for the same reason.
 * - A **union of literals** — string, number, boolean, `null`, `undefined` — yields each
 *   member as `|value`, the way TypeScript itself writes the union: `|newer`, `|unordered`.
 *   The prefix is what lets one flat list carry both kinds, and what makes a type that
 *   changes *kind* (an object becoming a union, or the reverse) read as every member
 *   removed rather than as nothing.
 * - Anything else yields `null`. A **callable** — `PageReader`, `Translate`, `CancelTimer`,
 *   and `AppComponent`, which is Svelte's `Component` and has a call signature — has a
 *   signature rather than fields, and freezing a callable type alias's signature is the
 *   type-text increment this ticket deliberately did not take. MICA-460 later froze the
 *   signatures of exported *functions* (`BASELINE_SIGNATURES`); these aliases are still
 *   outside it. An **index signature** (`M3Tokens`, `Messages`) has
 *   no named members at all.
 *
 * Optionality is carried in the encoding and compared in both directions (MICA-434): see
 * the shape arm of `breakingChanges` for why each is a break.
 */
const shapeMembers = (checker: any, symbol: any): string[] | null => {
  if ((symbol.declarations ?? []).length === 0) return null;
  const type = checker.getDeclaredTypeOfSymbol(symbol);

  const LITERALISH =
    ts.TypeFlags.StringLiteral |
    ts.TypeFlags.NumberLiteral |
    ts.TypeFlags.BooleanLiteral |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined;
  if (type.isUnion() && type.types.every((t: any) => t.flags & LITERALISH)) {
    return type.types
      .map((t: any) =>
        t.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)
          ? `|${String(t.value)}`
          : `|${String(t.intrinsicName)}`
      )
      .sort();
  }

  if (type.getCallSignatures().length > 0) return null;

  const members: string[] = checker
    .getPropertiesOfType(type)
    // A synthetic member the compiler invented is not a name anybody writes — see
    // `returnMembers`.
    .filter((member: any) => !member.name.startsWith('__'))
    .map((member: any) => `${member.name}${member.flags & ts.SymbolFlags.Optional ? '?' : ''}`)
    .sort();
  return members.length === 0 ? null : members;
};

/**
 * MICA-398. The literal-union first parameter of each method on a published object type,
 * as `Type.method` → its members, sorted. See `TypedEntry.parameterUnions`.
 *
 * Read off the declared type like `shapeMembers`; a method with more than one signature is
 * read at its last, as `returnMembers` reads a hook. Anything that is not a union of string
 * literals — `string`, a generic, no parameter at all — yields nothing.
 */
const literalParameters = (
  checker: any,
  symbol: any,
  typeName: string
): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  if ((symbol.declarations ?? []).length === 0) return out;
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  for (const member of checker.getPropertiesOfType(type)) {
    const declaration = member.valueDeclaration ?? (member.declarations ?? [])[0];
    if (declaration === undefined) continue;
    const signatures = checker.getTypeOfSymbolAtLocation(member, declaration).getCallSignatures();
    if (signatures.length === 0) continue;
    const first = signatures[signatures.length - 1].getParameters()[0];
    if (first === undefined) continue;
    const parameter = checker.getTypeOfSymbolAtLocation(first, declaration);
    const literals = parameter.isUnion() ? parameter.types : [parameter];
    if (literals.every((t: any) => t.flags & ts.TypeFlags.StringLiteral)) {
      out[`${typeName}.${member.name}`] = literals.map((t: any) => String(t.value)).sort();
    }
  }
  return out;
};

/**
 * MICA-188. A hook by name — `use` followed by a capital, which is the whole convention
 * in this tree and the one an add-on author reads a name by.
 *
 * Deliberately not "every exported function": `defineApp`, `bootAddOn` and `messageOf`
 * return objects too, and freezing their shapes would put a per-member baseline in front
 * of code that is not the thing MICA-127 broke. The hooks are the surface an app
 * destructures, and destructuring is what turns a dropped member into a `TypeError` at the
 * consumer rather than a compile error anybody in this tree would see.
 */
const HOOK_NAME = /^use[A-Z]/;

/**
 * MICA-400. A store factory by name — `create` followed by a capital: `createCrudStore`,
 * `createPagedStore`, `createReactionStore`. What one returns is destructured exactly as a
 * hook's is, and `createCrudStore`'s return type is published under no name, so neither the
 * hook arm nor the shape arm reads it. Freezing it as a factory return is what holds it
 * without making `CrudStore` a public type, which would be a one-way door of its own.
 */
const FACTORY_NAME = /^create[A-Z]/;

/**
 * The members of what a hook returns, or `null` when there is nothing to freeze.
 *
 * Read off the hook's **call signature** through the checker rather than off `Facets` in
 * `sdk/host/facets.ts`. `Facets` is cheaper — one interface, already a type, no signature
 * resolution — and it is the wrong source: a hook is free to reshape what its facet hands
 * back before returning it (wrap it, add a member, drop one, return a projection), and any
 * such hook would then be checked against a shape it does not publish. The checker answers
 * for the function an add-on actually calls, which is the only shape that can break one.
 *
 * The **last** call signature is the one read, matching how an overloaded call resolves
 * for the most general argument list; every hook in this tree has exactly one, so this is
 * a rule for the day one does not.
 *
 * A union return type yields only the properties common to every branch, which is the
 * conservative answer: a member an add-on cannot reach without narrowing is not one this
 * gate should promise.
 */
const returnMembers = (
  checker: any,
  symbol: any,
  overloads: 'last' | 'every' = 'last'
): string[] | null => {
  const declaration = symbol.valueDeclaration ?? (symbol.declarations ?? [])[0];
  if (declaration === undefined) return null;

  const type = checker.getTypeOfSymbolAtLocation(symbol, declaration);
  const signatures = type.getCallSignatures();
  if (signatures.length === 0) return null;

  const read = (signature: any): string[] =>
    checker
      .getPropertiesOfType(checker.getReturnTypeOfSignature(signature))
      // A synthetic member the compiler invented (`__@iterator`, an index signature's
      // placeholder) is not a name anybody writes, so it is not part of the contract.
      .filter((member: any) => !member.name.startsWith('__'))
      .map((member: any) => `${member.name}${member.flags & ts.SymbolFlags.Optional ? '?' : ''}`);

  // MICA-400. A factory is read over **every** overload and keeps what all of them return
  // alike — `createCrudStore`'s declaration form and its string form both hand back a
  // `CrudStore`, and a member only one door returns is not one an add-on can count on,
  // the same conservative answer a union return gets.
  const members =
    overloads === 'last'
      ? read(signatures[signatures.length - 1]).sort()
      : signatures
          .map(read)
          .reduce((common: string[], next: string[]) => common.filter((m) => next.includes(m)))
          .sort();

  return members.length === 0 ? null : members;
};

/**
 * MICA-460. How a signature is printed: in full, with nothing elided, arrows rather than
 * method syntax. `NoTruncation` is the one that matters — without it the checker cuts a long
 * type to `...` and two different signatures print the same.
 */
const SIGNATURE_FORMAT =
  ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature;

/** One printer for every signature, so the canonical text never depends on which call made it. */
const signaturePrinter = ts.createPrinter({ removeComments: true });

/**
 * MICA-460. A printed signature in canonical form, or `null` if the text does not parse back
 * as a type.
 *
 * ## Why not compare the checker's text as it comes
 *
 * Because it is not a function of the signature alone. The checker orders a union's members by
 * an internal type id, assigned in the order types happen to be created while checking, so the
 * same declaration prints differently when the program is built in a different order. Measured
 * on `5e384216`: building this file's program with its roots reversed reprints
 * `useAppRegistryWrite` with the 41-member permission union in another order, and nothing else
 * changes. A sibling editing an unrelated file can shift that order too, and a gate that turns
 * red over an edit to something else teaches a lane to re-freeze without reading.
 *
 * So the text is parsed back as a type and every union is sorted by its members' own canonical
 * text, innermost first, then printed once more and its whitespace collapsed. Measured: zero
 * difference between all roots in order, all roots reversed, and each published entry built
 * alone. **Only unions are sorted.** An intersection keeps the order it was written in, and so
 * does an overload list, because resolution reads both in order — reordering either is a change
 * an add-on can feel.
 */
const canonicalSignature = (printed: string): string | null => {
  const source = ts.createSourceFile(
    'signature.ts',
    `type __ = ${printed};`,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS
  );
  if (source.parseDiagnostics.length > 0 || source.statements.length !== 1) return null;
  const print = (node: any, file: any): string =>
    signaturePrinter.printNode(ts.EmitHint.Unspecified, node, file);

  const [result] = ts.transform(source, [
    (context: any) => (root: any) => {
      const visit = (node: any): any => {
        const next = ts.visitEachChild(node, visit, context);
        if (!ts.isUnionTypeNode(next)) return next;
        const sorted = next.types
          .map((member: any) => [print(member, source), member] as const)
          .sort(([a]: readonly [string, unknown], [b]: readonly [string, unknown]) =>
            a < b ? -1 : a > b ? 1 : 0
          )
          .map(([, member]: readonly [string, unknown]) => member);
        return context.factory.updateUnionTypeNode(next, context.factory.createNodeArray(sorted));
      };
      return ts.visitNode(root, visit);
    }
  ]).transformed;
  return print(result.statements[0].type, result).replace(/\s+/g, ' ').trim();
};

/**
 * Whether a resolved value is a component: the `default` of an ambient
 * `declare module '*.svelte'`, which is all this program can see of a `.svelte` file.
 *
 * Its printed signature is Svelte's own `Component` type, identical for all ninety, so it says
 * nothing about the component — its props are what `BASELINE_PROPS` freezes. Decided off the
 * declaration rather than off the barrel parse, and `froze the signature of every published
 * function` holds the two to the same list, so neither can quietly drop a name.
 */
const isAmbientComponent = (declaration: any): boolean => {
  for (let node = declaration; node !== undefined; node = node.parent) {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
      return node.name.text === '*.svelte';
    }
  }
  return false;
};

/**
 * MICA-460. Every call signature of one exported value, canonical and in declaration order, or
 * `null` when it is callable and one of them would not read back. A value with no call
 * signature is not asked — see `TypedEntry.signatures`.
 */
const callSignatures = (checker: any, symbol: any, declaration: any): string[] | null => {
  const signatures = checker.getTypeOfSymbolAtLocation(symbol, declaration).getCallSignatures();
  const printed = signatures.map((signature: any) =>
    canonicalSignature(checker.signatureToString(signature, undefined, SIGNATURE_FORMAT))
  );
  return printed.some((text: string | null) => text === null) ? null : printed;
};

/**
 * Every entry point's exports as the typechecker resolves them, classified.
 *
 * **One program for the whole file.** `ts.createProgram` over these four roots costs about
 * 0.8s and pulls in ~420 files; doing it per test would multiply that by however many
 * assertions read it. It is called once, at `describe` scope, and the result passed around.
 *
 * Three details that decide whether the answer is right:
 *
 * - **The ambient declarations are root files too**, and they are read out of the tsconfig's
 *   own file list rather than named here, so a new `.d.ts` is picked up on its own. What
 *   they carry is `declare module '*.svelte'`: without it every
 *   `export { default as Button } from './ui/Button.svelte'` would resolve to nothing and
 *   ~90 components would be misfiled as type-only. Three separate things supply it here —
 *   `sdk/env.d.ts`, `web/src/vite-env.d.ts` and `"types": [..., "svelte", ...]` in the
 *   config — and deleting any two still leaves it resolving, which was measured rather than
 *   assumed. The floors in `asked the typechecker about every entry point` are what would
 *   make losing all three loud instead of a quietly shrunken list.
 * - **A type-only *specifier* wins over the symbol it points at.** `export type { X }`
 *   erases `X` whatever `X` is, so the keyword on the line decides, not the target's flags.
 * - **An alias that resolves to nothing is a type, not a value.** A symbol with no
 *   declarations behind it did not resolve, and claiming it as a runtime value would put a
 *   name in the wrong list.
 *
 *   The two overlapped on the one case in this tree that needed either — until MICA-189
 *   moved the interface into `ui/recentlyDeleted.ts`, where it resolves. Kept for the next
 *   one: `components.ts` wrote
 *   `export type { RecentlyDeletedItem } from './ui/RecentlyDeleted.svelte'`; the target was
 *   an `interface` in a `.svelte` module context this program cannot see, so
 *   `getAliasedSymbol` hands back the unknown symbol, which does carry `SymbolFlags.Value`
 *   — measured: with neither guard, that pure type is filed as a runtime value and the
 *   cross-check against `import *` fails by exactly one name. Both rules are kept because
 *   they generalise differently: one covers a resolvable value re-exported as a type, the
 *   other covers an unresolvable target exported without the keyword.
 *
 * `noEmit` is passed explicitly even though the config already sets it, and `program.emit()`
 * is never called: a compiler invocation that scatters `.d.ts` files across the tree is a
 * failure mode this repo has already hit once.
 */
const typecheckerExports = (): Record<string, TypedEntry> => {
  const configPath = join(SDK_DIR, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, (file: string) => readFileSync(file, 'utf8'));
  if (read.error) {
    throw new Error(
      `sdk/tsconfig.json: ${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`
    );
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, SDK_DIR, undefined, configPath);
  const ambient: string[] = parsed.fileNames.filter((file: string) => file.endsWith('.d.ts'));

  const program = ts.createProgram(
    [...Object.values(ENTRY_FILES).map((file) => join(SDK_DIR, file)), ...ambient],
    { ...parsed.options, noEmit: true }
  );
  const checker = program.getTypeChecker();

  const out: Record<string, TypedEntry> = {};
  for (const [id, file] of Object.entries(ENTRY_FILES)) {
    const source = program.getSourceFile(join(SDK_DIR, file));
    // Not an `expect`: the helpers here run before any test body, so a missing root has to
    // stop the file rather than let a later comparison run against an empty list.
    if (source === undefined) throw new Error(`sdk/${file} is not in the program`);
    const symbol = checker.getSymbolAtLocation(source);
    if (symbol === undefined) throw new Error(`sdk/${file} resolved to no module symbol`);

    const values: string[] = [];
    const types: string[] = [];
    const hooks: Record<string, string[]> = {};
    const factories: Record<string, string[]> = {};
    const shapes: Record<string, string[]> = {};
    const parameterUnions: Record<string, string[]> = {};
    const signatures: Record<string, string[] | null> = {};
    const components: string[] = [];
    for (const exported of checker.getExportsOfModule(symbol)) {
      if (exported.name === 'default') continue;
      const typeOnlySpecifier = (exported.declarations ?? []).some(
        (d: any) => ts.isExportSpecifier(d) && (d.isTypeOnly || d.parent.parent.isTypeOnly)
      );
      let resolved = exported;
      if (resolved.flags & ts.SymbolFlags.Alias) {
        try {
          resolved = checker.getAliasedSymbol(resolved);
        } catch {
          // An alias the checker refuses to follow is not a runtime value either.
        }
      }
      const unresolved = (resolved.declarations ?? []).length === 0;
      const isValue =
        !typeOnlySpecifier && !unresolved && Boolean(resolved.flags & ts.SymbolFlags.Value);
      (isValue ? values : types).push(exported.name);

      if (isValue && HOOK_NAME.test(exported.name)) {
        const members = returnMembers(checker, resolved);
        if (members !== null) hooks[exported.name] = members;
      }
      if (isValue && FACTORY_NAME.test(exported.name)) {
        const members = returnMembers(checker, resolved, 'every');
        if (members !== null) factories[exported.name] = members;
      }
      if (isValue) {
        // MICA-460. Same program again; a signature is one more question of the symbol.
        const declaration = resolved.valueDeclaration ?? resolved.declarations[0];
        if (isAmbientComponent(declaration)) {
          components.push(exported.name);
        } else if (
          checker.getTypeOfSymbolAtLocation(resolved, declaration).getCallSignatures().length > 0
        ) {
          signatures[exported.name] = callSignatures(checker, resolved, declaration);
        }
      }
      if (!isValue) {
        // MICA-185. Same program, no second `createProgram`: the checker already holds the
        // resolved symbol, and the declared type is one more question of it.
        const members = shapeMembers(checker, resolved);
        if (members !== null) shapes[exported.name] = members;
        Object.assign(parameterUnions, literalParameters(checker, resolved, exported.name));
      }
    }
    out[id] = {
      values: values.sort(),
      types: types.sort(),
      hooks,
      factories,
      shapes,
      parameterUnions,
      signatures,
      components: components.sort()
    };
  }
  return out;
};

// ---------------------------------------------------------------------------
// The frozen contract
// ---------------------------------------------------------------------------

/**
 * Exported string vocabularies, and their members.
 *
 * The third silent break shape, and the one neither an export list nor a prop list sees:
 * on 2026-08-?? `'sound'` was dropped from `ALL_PERMISSIONS`. The export was still there
 * and still an array, so nothing moved — but `AppPermission` is *derived* from that array
 * and `defineApp` never validates `manifest.permissions` against it at runtime (it types
 * the field and defaults it to `[]`, nothing more). A published bundle declaring the
 * removed name therefore keeps loading with the declaration silently ignored, which is
 * worse than a refusal: the manifest still says the app asks for it.
 *
 * Any exported array of strings is treated as a vocabulary, so a second one added later is
 * covered without touching this code.
 */
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string');

const vocabularies = (module: Record<string, unknown>): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(module)) {
    if (isStringArray(value)) out[name] = [...value].sort();
  }
  return out;
};

/**
 * The runtime export names of each entry point as of `BASELINE_VERSION`. **Frozen, and
 * not a file anybody maintains** — additions never need writing down, because they break
 * nobody. The only reason to edit this list is a removal, and editing it instead of
 * bumping `SDK_CONTRACT_VERSION` is a deliberate, reviewable lie in a diff rather than a
 * silence.
 *
 * `focusTrap` and `messageOf` (MICA-172) are the exception that proves the rule, and they
 * were written down on purpose. An addition is invisible to this gate until it is in the
 * baseline — so an export added and then removed two months later is a silent narrowing,
 * which is the one failure this whole file exists to prevent and the only one a *new*
 * export is uniquely exposed to. Recording them at the moment they were added is what makes
 * their eventual removal a reported break rather than nothing at all.
 *
 * Adding them does **not** move `SDK_CONTRACT_VERSION`, for the same reason `ALL_CAPABILITIES`
 * below does not: nothing compiled against v1 loses a name it was resolving. Bumping the pin
 * would announce a break to add-on authors that has not happened.
 */
const BASELINE_EXPORTS: Record<string, string[]> = {
  '@mica/sdk': [
    // MICA-427: the moderation push's event name, its two actions, and its narrowing.
    'MODERATION_ACTIONS',
    'MODERATION_APP_EVENT',
    'parseModerationEvent',
    // MICA-410
    'AccountMenu',
    'ALL_PERMISSIONS',
    'AddIcon',
    // MICA-308: an add-on's server half, declared once for its resource and its UI.
    'addonError',
    'addonOutput',
    'AirplaneIcon',
    'AppIconTile',
    'AppPermissionError',
    'ArchiveIcon',
    'ArrowDownLeftIcon',
    'ArrowUpRightIcon',
    'availableLocales',
    'Avatar',
    'BackspaceIcon',
    'BatteryIcon',
    'BellIcon',
    'BluetoothIcon',
    'Button',
    'CheckCircleIcon',
    'CheckIcon',
    'ChevronDownIcon',
    'ChevronLeftIcon',
    'ChevronRightIcon',
    // MICA-416
    'ClaimHandle',
    'ClockIcon',
    'CloseIcon',
    'ConfirmDialog',
    // MICA-392: the shared DM inbox and thread, an addition.
    'DmInbox',
    'DmThread',
    'DocumentIcon',
    'EditIcon',
    // MICA-416
    'EditProfile',
    'EmojiPicker',
    'EmptyMailIcon',
    'EmptyPhotoIcon',
    'EmptyState',
    'FALLBACK_LOCALE',
    'FlagIcon',
    'FlashlightIcon',
    'FlipCameraIcon',
    'FloatingActionButton',
    'MICA_BUILD_INFO',
    'MICA_VERSION',
    'HomeIcon',
    'KeypadIcon',
    'LightningWarningIcon',
    'LinkIcon',
    'ListBulletIcon',
    'ListItem',
    'LocationIcon',
    'MediaThumb',
    'MessageBar',
    'MessageIcon',
    'MessageStatusIcon',
    'MicrophoneIcon',
    'MoonIcon',
    'MusicNoteIcon',
    'NO_REACTIONS',
    'PaperclipIcon',
    'PauseIcon',
    'PhoneIcon',
    'PhotoIcon',
    'PhotoPickerModal',
    'PlayIcon',
    'plural',
    'ReactionBar',
    'registerMessages',
    'RepeatIcon',
    'RepeatOneIcon',
    'ReplyIcon',
    'ReportButton',
    'ReportDialog',
    // Added at v1 rather than captured with the rest of the list (MICA-173). An addition
    // never needs writing down — the gate only reads this list for removals — but this one
    // is the pin an add-on's own compatibility check imports, so dropping it later would
    // break exactly the code this export was created to enable. Listing it is what makes
    // that a failure instead of a silent widening in the other direction.
    'SDK_CONTRACT_VERSION',
    'Screen',
    'SearchBar',
    'SearchIcon',
    'SegmentedControl',
    'SendIcon',
    // MICA-310: a refusal keeps the catalog key the server named; `isRefusal` reads it.
    'ServiceRefusal',
    'SettingsSection',
    'ShareIcon',
    'ShareSquareIcon',
    'ShuffleIcon',
    'SignalIcon',
    'Skeleton',
    'SkipNextIcon',
    'SkipPreviousIcon',
    'SpeakerIcon',
    'SpeakerOffIcon',
    'StarIcon',
    'StopIcon',
    't',
    'THUMBNAIL_MAX_DIMENSION',
    'THUMBNAIL_QUALITY',
    'TabBar',
    'ToggleSwitch',
    'TrashIcon',
    'useLocale',
    'UsersIcon',
    'appStorageBytes',
    'byNewest',
    'clearAppStorage',
    'computeThumbnailSize',
    'createCrudStore',
    'createPagedStore',
    'createReactionStore',
    'defineAddonService',
    'defineApp',
    'encodeCanvas',
    'fade',
    'fetchCatalog',
    'filterByQuery',
    // MICA-419: the one way to turn a tile into a class string, now that `color` is gone.
    'flattenTile',
    'focusTrap',
    'fly',
    'formatCurrency',
    'formatDate',
    'formatDuration',
    // MICA-445: the number formatter that follows the player's choice. Recorded when added.
    'formatNumber',
    'formatRelativeTime',
    'formatTime',
    'formatTimestamp',
    'getRemoteCatalogUrl',
    'getTrustedRemoteAppHosts',
    'hostRuntime',
    // MICA-417
    'initialsOf',
    'isBrowser',
    // MICA-310
    'isRefusal',
    'loadImage',
    'makeThumbnail',
    'messageOf',
    'onAppForeground',
    // `onAppMount`, `hydrateSettings`, `registerPersistedReset` and
    // `registerPersistedRehydrate` were taken off both barrels on 2026-10-19, in the add-on
    // boundary wave — see the add-on bundle's list below.
    'onAppUnmount',
    'pendingReportCount',
    'placeholderAvatar',
    'placeholderPhoto',
    'placeholderPhotos',
    'releaseCanvas',
    'renderMarkdown',
    // `setRemoteCatalogUrl` and `setTrustedRemoteAppHosts` stood here and were taken off on
    // purpose, without a `SDK_CONTRACT_VERSION` bump, and on a different ground from the
    // four above. This key is `index.ts`, which the package publishes under no subpath
    // (`UNPUBLISHED_BY_DESIGN`), so nothing outside this tree compiled
    // against it; and the two were never on `addon.ts`, the barrel an add-on did compile
    // against. They let any in-process app rewrite the phone's trusted add-on hosts and its
    // Store catalog. `NEVER_EXPORTED` below is what keeps them off.
    'thumbnailFromImage',
    'tileFromColorClasses',
    'tokenizeRichText',
    'unreadMailCount',
    'unreadMessagesCount',
    'useAccount',
    'useAccounts',
    'useAdmin',
    'useAppAction',
    'useAppEvents',
    'useAppLevels',
    'useAppRegistry',
    'useBank',
    'useCall',
    'useCamera',
    'useClock',
    'useContacts',
    'useDeepLink',
    'useDevTools',
    // MICA-390: one app's direct messages on the shared `dms` service.
    'useDirectMessages',
    'useDisplay',
    'useHighscores',
    'useJobs',
    'useKeybinds',
    'useLocation',
    'useMail',
    'useMarketplace',
    'useMedia',
    'useMessages',
    'useMusic',
    'useNavigation',
    'useNotificationSettings',
    'useNotifications',
    'usePagedList',
    'usePersisted',
    'usePhoneNotification',
    'useReport',
    'useReports',
    'useScrollDetect',
    'useService',
    'useSound',
    'useStorage',
    'useSystemHardware',
    'useTheme',
    'useTimer',
    'useWallpaper',
    // Captured by MICA-180, which added the arm below that reports a name on the live
    // surface no baseline mentions. These were already public and already reachable; all
    // that was missing was the record of anybody deciding so. Appended rather than sorted
    // in, following the MICA-173 entry above: the diff that adds a promise should be
    // legible as one.
    'ALL_CAPABILITIES',
    'PRIVACY_NOTICE_TEXT',
    // MICA-260: the device vocabulary an `AppManifest.devices` member is drawn from.
    'ALL_DEVICES',
    'RecentlyDeleted',
    'useAppRegistryWrite',
    'useClockWrite',
    'useDisplayWrite',
    'useKeybindsWrite',
    'useLockScreen',
    'useLockScreenWrite',
    'useNotificationSettingsWrite',
    'useSystemHardwareWrite',
    'useThemeWrite',
    'useWallpaperWrite',
    // MICA-192: the licence notice a player reads in Settings > About, published
    // for the same reason PRIVACY_NOTICE_TEXT is — an add-on carries the same licence.
    'MICA_BRANCH',
    'MICA_SOURCE_URL',
    'LICENSE_COPYRIGHT',
    'LICENSE_FREEDOMS',
    'LICENSE_NAME',
    'LICENSE_SOURCE_OFFER',
    'LICENSE_SPDX',
    'LICENSE_WARRANTY',
    'sourceUrlForBuild',
    'useSourceUrl',
    // MICA-249: streamer mode, a read-only flag every add-on that draws a picture may honour.
    'useStreamerMode',
    // MICA-286: an app answers the home search for its own rows.
    'useSearchProvider',
    // MICA-247: an app puts up to three switches of its own in the control center.
    'useControlCenter',
    // MICA-294: a scale-corrected pointer drag (DOM only, no facet), and whether this app is
    // on an open screen — the stop to `onAppForeground`'s start.
    'measureDragRatio',
    'pointerDrag',
    'useAppVisible'
  ],
  '@mica/sdk (add-on bundle)': [
    // MICA-427: the moderation push's event name, its two actions, and its narrowing.
    'MODERATION_ACTIONS',
    'MODERATION_APP_EVENT',
    'parseModerationEvent',
    // MICA-410
    'AccountMenu',
    'ALL_PERMISSIONS',
    'AddIcon',
    // MICA-308: an add-on's server half, declared once for its resource and its UI.
    'addonError',
    'addonOutput',
    'AirplaneIcon',
    'AppIconTile',
    'AppPermissionError',
    'ArchiveIcon',
    'ArrowDownLeftIcon',
    'ArrowUpRightIcon',
    'availableLocales',
    'Avatar',
    'BackspaceIcon',
    'BatteryIcon',
    'BellIcon',
    'BluetoothIcon',
    'Button',
    'CheckCircleIcon',
    'CheckIcon',
    'ChevronDownIcon',
    'ChevronLeftIcon',
    'ChevronRightIcon',
    // MICA-416
    'ClaimHandle',
    'ClockIcon',
    'CloseIcon',
    'ConfirmDialog',
    // MICA-392: the shared DM inbox and thread, an addition.
    'DmInbox',
    'DmThread',
    'DocumentIcon',
    'EditIcon',
    // MICA-416
    'EditProfile',
    'EmojiPicker',
    'EmptyMailIcon',
    'EmptyPhotoIcon',
    'EmptyState',
    'FALLBACK_LOCALE',
    'FlagIcon',
    'FlashlightIcon',
    'FlipCameraIcon',
    'FloatingActionButton',
    'MICA_BUILD_INFO',
    'MICA_VERSION',
    'HomeIcon',
    'KeypadIcon',
    'LightningWarningIcon',
    'LinkIcon',
    'ListBulletIcon',
    'ListItem',
    'LocationIcon',
    'MediaThumb',
    'MessageBar',
    'MessageIcon',
    'MessageStatusIcon',
    'MicrophoneIcon',
    'MoonIcon',
    'MusicNoteIcon',
    'NO_REACTIONS',
    'PaperclipIcon',
    'PauseIcon',
    'PhoneIcon',
    'PhotoIcon',
    'PhotoPickerModal',
    'PlayIcon',
    'plural',
    'ReactionBar',
    'registerMessages',
    'RepeatIcon',
    'RepeatOneIcon',
    'ReplyIcon',
    'ReportButton',
    'ReportDialog',
    // Added at v1 rather than captured with the rest of the list (MICA-173). An addition
    // never needs writing down — the gate only reads this list for removals — but this one
    // is the pin an add-on's own compatibility check imports, so dropping it later would
    // break exactly the code this export was created to enable. Listing it is what makes
    // that a failure instead of a silent widening in the other direction.
    'SDK_CONTRACT_VERSION',
    'Screen',
    'SearchBar',
    'SearchIcon',
    'SegmentedControl',
    'SendIcon',
    // MICA-310: a refusal keeps the catalog key the server named; `isRefusal` reads it.
    'ServiceRefusal',
    'SettingsSection',
    'ShareIcon',
    'ShareSquareIcon',
    'ShuffleIcon',
    'SignalIcon',
    'Skeleton',
    'SkipNextIcon',
    'SkipPreviousIcon',
    'SpeakerIcon',
    'SpeakerOffIcon',
    'StarIcon',
    'StopIcon',
    't',
    'THUMBNAIL_MAX_DIMENSION',
    'THUMBNAIL_QUALITY',
    'TabBar',
    'ToggleSwitch',
    'TrashIcon',
    'useLocale',
    'UsersIcon',
    'appStorageBytes',
    'bootAddOn',
    'byNewest',
    'clearAppStorage',
    'computeThumbnailSize',
    'createCrudStore',
    'createPagedStore',
    'createReactionStore',
    'defineAddonService',
    'defineApp',
    'encodeCanvas',
    'fade',
    'filterByQuery',
    // MICA-419, as above.
    'flattenTile',
    'focusTrap',
    'fly',
    'formatCurrency',
    'formatDate',
    'formatDuration',
    // MICA-445: the number formatter that follows the player's choice. Recorded when added.
    'formatNumber',
    'formatRelativeTime',
    'formatTime',
    'formatTimestamp',
    'hostRuntime',
    // MICA-417
    'initialsOf',
    'isBrowser',
    // MICA-310
    'isRefusal',
    'loadImage',
    'makeThumbnail',
    'messageOf',
    'onAppForeground',
    // Four names were removed here on 2026-10-19 in the add-on boundary wave, and the
    // contract stayed at 1 because SDK 1 is unreleased. `onAppMount` ran its handler once per
    // session under an app that stays mounted, and synchronously when called outside a
    // component; `onAppForeground` is the hook that does what it promised.
    // `hydrateSettings`, `registerPersistedReset` and `registerPersistedRehydrate` are the
    // shell's settings plumbing, reached through no permission; the shell imports them by
    // path from `host/seam/`. `NEVER_EXPORTED` keeps those three off.
    'onAppUnmount',
    'pendingReportCount',
    'releaseCanvas',
    'renderMarkdown',
    'thumbnailFromImage',
    'tileFromColorClasses',
    'tokenizeRichText',
    'unreadMailCount',
    'unreadMessagesCount',
    'useAccount',
    'useAccounts',
    'useAdmin',
    'useAppAction',
    'useAppEvents',
    'useAppLevels',
    'useAppRegistry',
    'useBank',
    'useCall',
    'useCamera',
    'useClock',
    'useContacts',
    'useDeepLink',
    'useDevTools',
    // MICA-390: one app's direct messages on the shared `dms` service.
    'useDirectMessages',
    'useDisplay',
    'useHighscores',
    'useJobs',
    'useKeybinds',
    'useLocation',
    'useMail',
    'useMarketplace',
    'useMedia',
    'useMessages',
    'useMusic',
    'useNavigation',
    'useNotificationSettings',
    'useNotifications',
    'usePagedList',
    'usePersisted',
    'usePhoneNotification',
    'useReport',
    'useReports',
    'useScrollDetect',
    'useService',
    'useSound',
    'useStorage',
    'useSystemHardware',
    'useTheme',
    'useTimer',
    'useWallpaper',
    // Captured by MICA-180, which added the arm below that reports a name on the live
    // surface no baseline mentions. These were already public and already reachable; all
    // that was missing was the record of anybody deciding so. Appended rather than sorted
    // in, following the MICA-173 entry above: the diff that adds a promise should be
    // legible as one.
    'ALL_CAPABILITIES',
    'PRIVACY_NOTICE_TEXT',
    // MICA-260: the device vocabulary an `AppManifest.devices` member is drawn from.
    'ALL_DEVICES',
    'RecentlyDeleted',
    'useAppRegistryWrite',
    'useClockWrite',
    'useDisplayWrite',
    'useKeybindsWrite',
    'useLockScreen',
    'useLockScreenWrite',
    'useNotificationSettingsWrite',
    'useSystemHardwareWrite',
    'useThemeWrite',
    'useWallpaperWrite',
    'placeholderAvatar',
    'placeholderPhoto',
    'placeholderPhotos',
    // MICA-192: the licence notice a player reads in Settings > About, published
    // for the same reason PRIVACY_NOTICE_TEXT is — an add-on carries the same licence.
    'MICA_BRANCH',
    'MICA_SOURCE_URL',
    'LICENSE_COPYRIGHT',
    'LICENSE_FREEDOMS',
    'LICENSE_NAME',
    'LICENSE_SOURCE_OFFER',
    'LICENSE_SPDX',
    'LICENSE_WARRANTY',
    'sourceUrlForBuild',
    'useSourceUrl',
    // MICA-249: streamer mode, a read-only flag every add-on that draws a picture may honour.
    'useStreamerMode',
    // MICA-286: an app answers the home search for its own rows.
    'useSearchProvider',
    // MICA-247: an app puts up to three switches of its own in the control center.
    'useControlCenter',
    // MICA-294: a scale-corrected pointer drag (DOM only, no facet), and whether this app is
    // on an open screen — the stop to `onAppForeground`'s start.
    'measureDragRatio',
    'pointerDrag',
    'useAppVisible'
  ],
  '@mica/sdk/app': ['defineApp', 'lazyBadge'],
  '@mica/sdk/core': [
    'DEFAULT_SEED',
    'NowPlayingCard',
    'backgroundForScheme',
    'buildSchemes',
    'cssVarBlock',
    'sanitizeSeed',
    'seedFromRgbString',
    // MICA-169: the server's `requires` answer, for the phone's own catalog. Core only.
    'useCapabilities',
    'useCaptureZoomBoost',
    'useNuiBridge'
  ],
  // MICA-311: the in-frame service mock for `pnpm dev` in the add-on template.
  // MICA-398: an add-on's screen mounted in a unit test against the same mock. Recorded
  // when added, so its later removal is a reported break rather than nothing.
  '@mica/sdk/dev': ['defineAddonMock', 'installAddonMock', 'mountAddon']
};

/**
 * The **type-only** export names of each entry point as of `BASELINE_VERSION` — the names
 * that resolve for the typechecker and vanish at compile time. MICA-182.
 *
 * Frozen on exactly the same terms as `BASELINE_EXPORTS` above, and hand-written for the
 * same reason: the value of this list is that a removal is a line somebody has to delete in
 * a diff. A generated snapshot would be cheaper to maintain and worth much less — the commit
 * that breaks the contract regenerates the snapshot in the same breath, and the reviewer
 * sees a file that "just updated" rather than a name that went away.
 *
 * `@mica/sdk/app` and `@mica/sdk/core` export no types at all today. They are written
 * down as empty rather than omitted, so `has a baseline to compare against` can assert all
 * entry points are present and a list that goes missing cannot read as "nothing to
 * check here".
 *
 * The single divergence between the two big lists is `CatalogEntry`, which is on `index.ts`
 * and deliberately not on `addon.ts` — see `SHELL_ONLY_BY_DESIGN`.
 */
const BASELINE_TYPE_EXPORTS: Record<string, string[]> = {
  '@mica/sdk': [
    // MICA-427: the moderation push an app receives for a row it owns.
    'ModerationAction',
    'ModerationEventPayload',
    // MICA-410
    'AccountMenuAccount',
    'AccountMenuAction',
    'AccountSearchQuery',
    // MICA-308
    'AddonActionInput',
    'AddonActionName',
    'AddonActionOutput',
    'AddonErrorAnswer',
    'AddonHandlers',
    'AddonServiceDeclaration',
    'AppActionOptions',
    'AppCapability',
    'AppComponent',
    // MICA-260
    'AppDevice',
    'AppEvent',
    'AppKeybindInput',
    'AppLevelsConfig',
    'AppManifest',
    'AppManifestInput',
    'AppPermission',
    'AppProps',
    'AppTile',
    'AppUpdate',
    'AppUpdateKind',
    'AudibleBroadcast',
    'CancelTimer',
    'Catalog',
    'CatalogEntry',
    'Contact',
    // MICA-247: `useControlCenter`'s return and the switch it takes.
    'ControlCenter',
    'ControlCenterToggle',
    'CreateListingInput',
    'CrudEvents',
    'CrudOptions',
    // MICA-390: what `useDirectMessages` answers in.
    'DirectMessage',
    'DirectMessageThread',
    'Facets',
    'FocusTrapOptions',
    'FollowListQuery',
    'FollowPage',
    'Host',
    'HostRuntime',
    'Invoice',
    'InvoiceActionOutcome',
    'JobActionOutcome',
    'JobLine',
    'JobView',
    'KeybindGroup',
    'ListingPage',
    'M3Tokens',
    'Mail',
    'Messages',
    'MusicError',
    'MusicErrorReason',
    'MusicNowPlaying',
    'MusicPosition',
    'MusicRepeat',
    'MusicSource',
    'MusicStatus',
    'NearbyBroadcast',
    'Note',
    'PageReader',
    'PagedListOptions',
    'PagedStore',
    'PersistedOptions',
    'ProvidedHit',
    'QueueEntry',
    'ReactionStore',
    'ReactionTarget',
    'ReactionTransport',
    'RecentlyDeletedItem',
    'ResolvedKeybindAction',
    'RunningApp',
    'SendMoneyInput',
    'SendMoneyOutcome',
    'SendNotificationOptions',
    'SubmitReportInput',
    'ThemeMode',
    'ThemeState',
    'TimeState',
    'ToastMessage',
    'BankHistory',
    'BankHistorySource',
    'Transaction',
    'Translate',
    'TranslateParams',
    'UIConversation',
    'UIMessage',
    'WallpaperPreset',
    'WallpaperState',
    'WidgetSize',
    // MICA-294: `pointerDrag`'s handlers, nameable so an add-on can pass them through.
    'PointerDragOptions'
  ],
  '@mica/sdk (add-on bundle)': [
    // MICA-427: the moderation push an app receives for a row it owns.
    'ModerationAction',
    'ModerationEventPayload',
    // MICA-410
    'AccountMenuAccount',
    'AccountMenuAction',
    'AccountSearchQuery',
    // MICA-308
    'AddonActionInput',
    'AddonActionName',
    'AddonActionOutput',
    'AddonErrorAnswer',
    'AddonHandlers',
    'AddonServiceDeclaration',
    'AppActionOptions',
    'AppCapability',
    'AppComponent',
    // MICA-260
    'AppDevice',
    'AppEvent',
    'AppKeybindInput',
    'AppLevelsConfig',
    'AppManifest',
    'AppManifestInput',
    'AppPermission',
    'AppProps',
    'AppTile',
    'AppUpdate',
    'AppUpdateKind',
    'AudibleBroadcast',
    'CancelTimer',
    'Catalog',
    'Contact',
    // MICA-247: `useControlCenter`'s return and the switch it takes.
    'ControlCenter',
    'ControlCenterToggle',
    'CreateListingInput',
    'CrudEvents',
    'CrudOptions',
    // MICA-390: what `useDirectMessages` answers in.
    'DirectMessage',
    'DirectMessageThread',
    'Facets',
    'FocusTrapOptions',
    'FollowListQuery',
    'FollowPage',
    'Host',
    'HostRuntime',
    'Invoice',
    'InvoiceActionOutcome',
    'JobActionOutcome',
    'JobLine',
    'JobView',
    'KeybindGroup',
    'ListingPage',
    'M3Tokens',
    'Mail',
    'Messages',
    'MusicError',
    'MusicErrorReason',
    'MusicNowPlaying',
    'MusicPosition',
    'MusicRepeat',
    'MusicSource',
    'MusicStatus',
    'NearbyBroadcast',
    'Note',
    'PageReader',
    'PagedListOptions',
    'PagedStore',
    'PersistedOptions',
    'ProvidedHit',
    'QueueEntry',
    'ReactionStore',
    'ReactionTarget',
    'ReactionTransport',
    'RecentlyDeletedItem',
    'ResolvedKeybindAction',
    'RunningApp',
    'SendMoneyInput',
    'SendMoneyOutcome',
    'SendNotificationOptions',
    'SubmitReportInput',
    'ThemeMode',
    'ThemeState',
    'TimeState',
    'ToastMessage',
    'BankHistory',
    'BankHistorySource',
    'Transaction',
    'Translate',
    'TranslateParams',
    'UIConversation',
    'UIMessage',
    'WallpaperPreset',
    'WallpaperState',
    'WidgetSize',
    // MICA-294: `pointerDrag`'s handlers, nameable so an add-on can pass them through.
    'PointerDragOptions'
  ],
  '@mica/sdk/app': [],
  '@mica/sdk/core': [],
  // MICA-398: `mountAddon`'s options and what it hands back.
  '@mica/sdk/dev': ['AddonMockDefinition', 'AddonMockTools', 'MountAddonOptions', 'MountedAddon']
};

/**
 * The props of each exported component as of `BASELINE_VERSION`, in the encoding
 * `encodeProp` produces. Frozen on the same terms as the export list above.
 */
const BASELINE_PROPS: Record<string, string[]> = {
  AccountMenu: [
    'accounts?',
    'actions?',
    'activeId?',
    'closeLabel',
    'heading?',
    'label',
    'onclose',
    'onswitch?',
    'testid?'
  ],
  AddIcon: ['class?'],
  AirplaneIcon: ['class?'],
  ArchiveIcon: ['class?'],
  ArrowDownLeftIcon: ['class?'],
  ArrowUpRightIcon: ['class?'],
  // MICA-395: exported and never frozen; recorded as they stand, not added to the surface.
  AppIconTile: ['class?', 'color', 'icon', 'name', 'size?'],
  Avatar: [
    'alt?',
    'bgClass?',
    'initials?',
    'name?',
    'showSilhouette?',
    'size?',
    'src?',
    'textClass?'
  ],
  BackspaceIcon: ['class?'],
  BatteryIcon: ['charge', 'class?'],
  BellIcon: ['class?'],
  BluetoothIcon: ['class?'],
  Button: ['...', 'children', 'class?', 'variant?'],
  CheckCircleIcon: ['class?'],
  CheckIcon: ['class?'],
  ChevronDownIcon: ['class?'],
  ChevronLeftIcon: ['class?'],
  ChevronRightIcon: ['class?'],
  ClaimHandle: ['busy?', 'hint?', 'oncancel?', 'onclaim', 'title?'],
  ClockIcon: ['class?'],
  CloseIcon: ['class?'],
  ConfirmDialog: [
    'cancelText?',
    'confirmText?',
    'confirmVariant?',
    'isLoading?',
    'message',
    'oncancel',
    'onconfirm',
    'title'
  ],
  // MICA-392.
  DmInbox: ['accountId', 'appId', 'empty', 'onopen'],
  DmThread: [
    'accountId',
    'appId',
    'bodyMax?',
    'bubble',
    'emoji?',
    'empty',
    'header',
    'onactivity',
    'onpage',
    'onreport',
    'peerAccountId',
    'placeholder'
  ],
  DocumentIcon: ['class?'],
  EditIcon: ['class?'],
  EditProfile: ['account', 'busy?', 'oncancel', 'onsave', 'title?'],
  EmojiPicker: ['class?', 'onselect'],
  EmptyMailIcon: ['class?'],
  EmptyPhotoIcon: ['class?'],
  EmptyState: ['class?', 'description', 'icon', 'title'],
  FlagIcon: ['class?'],
  FlashlightIcon: ['class?'],
  FlipCameraIcon: ['class?'],
  FloatingActionButton: ['collapsed?', 'icon', 'label', 'onclick', 'raised?', 'title'],
  HomeIcon: ['class?'],
  KeypadIcon: ['class?'],
  LightningWarningIcon: ['class?'],
  LinkIcon: ['class?'],
  ListBulletIcon: ['class?'],
  ListItem: ['children', 'class?', 'onclick'],
  LocationIcon: ['class?'],
  MediaThumb: ['alt', 'class?', 'fit?', 'item', 'prefer?'],
  // MICA-395: re-frozen once the parser read the inline `}: { … } = $props()` form. The old
  // row was that type literal's first member alone, so every other prop was unpinned.
  MessageBar: [
    'above',
    'busy?',
    'canSend',
    'leading',
    'maxlength',
    'onsend',
    'placeholder?',
    'value?'
  ],
  MessageIcon: ['class?'],
  MessageStatusIcon: ['class?', 'status?'],
  MicrophoneIcon: ['class?'],
  MoonIcon: ['class?'],
  MusicNoteIcon: ['class?'],
  NowPlayingCard: ['compact?', 'mode?', 'music', 'onopen'],
  PaperclipIcon: ['class?'],
  PauseIcon: ['class?'],
  PhoneIcon: ['class?'],
  PhotoIcon: ['class?'],
  PhotoPickerModal: [
    'multiSelect?',
    'onclose',
    'onmultichange',
    'onselect',
    'selectedIds?',
    'showRemove?',
    'title?'
  ],
  PlayIcon: ['class?'],
  ReactionBar: ['class?', 'ontoggle', 'summary?'],
  RepeatIcon: ['class?'],
  RepeatOneIcon: ['class?'],
  ReplyIcon: ['class?'],
  // MICA-395: exported and never frozen; recorded as they stand, not added to the surface.
  RecentlyDeleted: ['emptyDescription?', 'emptyTitle?', 'items', 'onpermanentdelete', 'onrestore'],
  ReportButton: ['class?', 'onclick', 'size?', 'subject'],
  ReportDialog: ['appId', 'onclose', 'targetId', 'targetTable'],
  Screen: ['actions', 'children', 'class?', 'onback', 'ontitleclick', 'overlay', 'title'],
  SearchBar: ['class?', 'focus?', 'focusRingClass?', 'placeholder?', 'value?'],
  SearchIcon: ['class?'],
  // MICA-395: re-frozen, as `MessageBar` above.
  SegmentedControl: ['aria-label', 'onchange', 'options?', 'selected?'],
  SendIcon: ['class?'],
  // MICA-395: exported and never frozen; recorded as they stand, not added to the surface.
  SettingsIcon: ['class?'],
  // MICA-395: re-frozen, as `MessageBar` above.
  SettingsSection: ['children', 'footer', 'headerAction', 'title'],
  ShareIcon: ['class?'],
  ShareSquareIcon: ['class?'],
  ShuffleIcon: ['class?'],
  SignalIcon: ['class?', 'level?'],
  // MICA-395: re-frozen, as `MessageBar` above.
  Skeleton: ['class?', 'count?', 'height?', 'rounded?'],
  SkipNextIcon: ['class?'],
  SkipPreviousIcon: ['class?'],
  SpeakerIcon: ['class?'],
  SpeakerOffIcon: ['class?'],
  StarIcon: ['class?', 'filled?'],
  StopIcon: ['class?'],
  // MICA-395: re-frozen, as `MessageBar` above.
  TabBar: ['aria-label', 'onchange', 'options?', 'selected?'],
  // MICA-395: re-frozen, as `MessageBar` above.
  ToggleSwitch: ['checked?', 'description', 'disabled?', 'id', 'label', 'onchange'],
  TrashIcon: ['class?'],
  UsersIcon: ['class?']
};

/**
 * The members of each exported vocabulary as of `BASELINE_VERSION`, frozen on the same
 * terms as the two lists above: additions pass, a member that disappears does not.
 */
const BASELINE_VOCABULARIES: Record<string, string[]> = {
  /**
   * `AppCapability` is derived from this array and `AppManifest.requires` is typed by it,
   * so a member dropped here is the `'sound'` break again in a second vocabulary: a
   * published add-on declaring the removed name keeps loading, `defineApp` stops
   * recognising the declaration, and the app is either hidden on every server or shown on
   * one that cannot run it. Recorded here so that is a red suite rather than a silence.
   *
   * Adding it does not move `SDK_CONTRACT_VERSION`, and should not. This widens what the
   * gate watches; it takes nothing away from anything already compiled against v1, which
   * is the only thing the pin is there to date-stamp. Bumping it would announce a break to
   * add-on authors that has not happened.
   */
  ALL_CAPABILITIES: ['money', 'jobs'],
  /** MICA-427. `ModerationAction` is derived from this; an app switches on its members. */
  MODERATION_ACTIONS: ['hidden', 'restored'],
  /**
   * MICA-260. `AppDevice` is derived from this and `AppManifest.devices` is typed by it;
   * a member dropped here would hide every add-on that named it, on every device.
   */
  ALL_DEVICES: ['phone', 'tablet'],
  ALL_PERMISSIONS: [
    'account',
    'admin',
    'app-events',
    'app-registry',
    'bank',
    'call',
    'camera',
    'clock',
    'contacts',
    // MICA-247.
    'control-center',
    'devtools',
    'display',
    'highscores',
    'jobs',
    'keybinds',
    'location',
    'mail',
    'marketplace',
    'media',
    'messages',
    'music',
    'navigation',
    'notification-settings',
    'notifications',
    'reports',
    'social',
    'storage',
    'system-hardware',
    'theme',
    'wallpaper',
    // Captured by MICA-180, which added the arm below that reports a name on the live
    // surface no baseline mentions. These were already public and already reachable; all
    // that was missing was the record of anybody deciding so. Appended rather than sorted
    // in, following the MICA-173 entry above: the diff that adds a promise should be
    // legible as one.
    'app-registry-write',
    'clock-write',
    'display-write',
    'keybinds-write',
    'lock-screen',
    'lock-screen-write',
    'notification-settings-write',
    'system-hardware-write',
    'theme-write',
    'wallpaper-write',
    // MICA-433: `useSearchProvider` was implicit, and every running add-on providing search
    // was handed each keystroke of the player's query. Appended, like the block above.
    'search'
  ]
};

/**
 * MICA-188. What every exported hook returns, member by member, frozen.
 *
 * The arm above the export list reads names at the module boundary; this one reads one
 * level in. `useTheme()` returning `{ theme }` where it used to return `{ theme, setTheme }`
 * keeps every other arm of this file green and breaks every add-on that destructured
 * `setTheme` — MICA-127, and the reason this list exists.
 *
 * Captured off the **checker**, from the same program the type arm builds, over the hooks
 * `@mica/sdk` publishes — see `returnMembers` for why not off `Facets`, and the
 * `freezes what every published hook returns` test for why `index.ts` and not `addon.ts`.
 *
 * Encoded like `BASELINE_PROPS`: a bare name, `name?` when the member is optional. Frozen
 * on the same terms as everything else here — additions never need writing down, and the
 * only reason to edit a line is a removal, which is a `SDK_CONTRACT_VERSION` bump.
 */
const BASELINE_HOOK_RETURNS: Record<string, string[]> = {
  // MICA-433 removed `citizenid` and `fetchCitizenId` from the facet for every app, core
  // included: nothing in the phone reads the citizenid any more. A removal, which would be a
  // bump, but SDK 1 is unreleased and the contract stays at 1 (523c1bbc).
  useAccount: [
    'bankBalance',
    'fetchBalance',
    'fetchPhoneNumber',
    'fetchTransactions',
    'historySource',
    'myPhoneNumber',
    'transactions',
    'transactionsLoaded'
  ],
  useAccounts: [
    'blockAccount',
    'createAccount',
    'followAccount',
    'getAccounts',
    'getFollowStats',
    'getFollowers',
    'getFollowing',
    'getMyAccounts',
    'getReactionsFor',
    'reactToTarget',
    'searchAccounts',
    'unblockAccount',
    'unfollowAccount',
    'unreactToTarget',
    'updateAccount'
  ],
  useAdmin: ['isAdmin', 'refreshAdmin'],
  useAppAction: ['busy', 'notify', 'run'],
  useAppEvents: ['clear', 'on', 'onAny'],
  useAppLevels: ['back', 'release', 'title'],
  useAppRegistry: [
    'bundledAddOns',
    'getFirstBootTime',
    'registryStore',
    'updateCount',
    'updatesStore'
  ],
  useAppRegistryWrite: [
    'installFromCatalog',
    'refreshUpdates',
    'registerAddOn',
    'registerApp',
    'unregisterApp',
    'updateApp'
  ],
  // MICA-294: a store, so its one member.
  useAppVisible: ['subscribe'],
  useBank: [
    'declineInvoice',
    'fetchInvoices',
    'invoices',
    'invoicesLoaded',
    'payInvoice',
    'sendMoney'
  ],
  useCall: [
    'answerCall',
    'callLog',
    'callStore',
    'endCall',
    'loadCallLog',
    'startCall',
    'toggleSpeaker'
  ],
  useCamera: ['isPreviewingPhoto', 'isTakingPhoto'],
  useClock: ['formattedTime', 'is24Hour', 'time'],
  useClockWrite: ['setIs24Hour'],
  // MICA-247.
  useControlCenter: ['registerToggle', 'setToggleActive'],
  useContacts: [
    'addContact',
    'contactsStore',
    'favoriteContacts',
    'getDeletedContacts',
    'restoreContact',
    'shareContact'
  ],
  useDevTools: ['devToolsUnlocked', 'lock', 'unlock'],
  // MICA-390
  useDirectMessages: ['markRead', 'send', 'thread', 'threads'],
  useDisplay: [
    'device',
    'displaySize',
    'displaySizeDefault',
    'frame',
    'homeGridColumns',
    'homeGridColumnsDefault',
    'homeGridColumnsMax',
    'homeGridColumnsMin',
    'homeGridRows',
    'homeGridRowsDefault',
    'homeGridRowsMax',
    'homeGridRowsMin',
    'isSizeLimited',
    'motionPreference',
    'motionPreferenceDefault',
    'phoneBox',
    'phoneScale',
    'reducedMotion'
  ],
  // MICA-444: `setIconShape` recorded when added, Settings-only like `setFrame`.
  useDisplayWrite: [
    'setDisplaySize',
    'setFrame',
    'setFrameColor',
    'setHomeGridSize',
    'setIconShape',
    'setMotionPreference'
  ],
  useHighscores: ['getLeaderboard', 'submitScore'],
  useJobs: ['fetchJobs', 'jobs', 'jobsLoaded', 'setActiveJob', 'setDuty'],
  useKeybinds: ['bindings', 'findConflict', 'groups', 'onKeybind'],
  useKeybindsWrite: ['resetBindings', 'setBinding'],
  // MICA-445: `numberFormat` and `setNumberFormat` recorded when added, Settings-only like
  // `setLocale`.
  useLocale: [
    'availableLocales',
    'locale',
    'numberFormat',
    'plural',
    'setLocale',
    'setNumberFormat',
    't'
  ],
  useLocation: ['setWaypoint', 'shareLocation'],
  useLockScreen: ['autoLockPolicy', 'autoLockPolicyChoices', 'hasPasscode'],
  useLockScreenWrite: ['clearPasscode', 'setAutoLockPolicy', 'setPasscode'],
  useMail: [
    'addReceivedMail',
    'archiveMail',
    'deleteMail',
    'mailStore',
    'markAsRead',
    'unreadMailCount'
  ],
  // MICA-521: `buy` recorded when added, core only like `bank.sendMoney`.
  useMarketplace: [
    'buy',
    'feedStore',
    'loadFeed',
    'loadMine',
    'markSold',
    'mineStore',
    'postListing',
    'removeListing',
    'searchListings',
    'viewListing'
  ],
  useMedia: [
    'capturePhoto',
    'deletePhoto',
    'dropNearby',
    'fullMedia',
    'getDeletedMedia',
    'media',
    'restoreMedia'
  ],
  useMessages: [
    'addReceivedMessage',
    'conversationsStore',
    'loadMessageReactions',
    'messageReactions',
    'sendMessage',
    'startText',
    'toggleMessageReaction',
    'unreadMessagesCount'
  ],
  useMusic: [
    'audibleBroadcasts',
    'canPlay',
    'clearMutedBroadcasters',
    'clearQueue',
    'cycleRepeat',
    'describeMusicError',
    'enqueue',
    'maxAudibleBroadcasts',
    'musicError',
    'musicHasNext',
    'musicHasPrevious',
    'musicIndex',
    'musicMuted',
    'musicNowPlaying',
    'musicPosition',
    'musicQueue',
    'musicRepeat',
    'musicShuffle',
    'musicSource',
    'musicStatus',
    'musicVolume',
    'muteAllNearby',
    'muteBroadcaster',
    'mutedBroadcasters',
    'nearbyBroadcasts',
    'nextTrack',
    'pauseMusic',
    'playQueueIndex',
    'playSource',
    'previousTrack',
    'removeFromQueue',
    'resumeMusic',
    'seekMusic',
    'setMusicMuted',
    'setMusicVolume',
    'setMuteAllNearby',
    'setRepeat',
    'stopMusic',
    'thumbnailUrlFor',
    'toggleBroadcasterMute',
    'toggleMusicMute',
    'toggleMuteAllNearby',
    'toggleShuffle',
    'unmuteBroadcaster'
  ],
  useNavigation: ['closePhone', 'currentApp', 'goHome', 'openApp'],
  useNotificationSettings: [
    'appNotificationPolicies',
    'appPolicyStore',
    'badgesEnabled',
    'customisedNotificationApps',
    'dndEnabled',
    'notificationSoundEnabled',
    'toastsEnabled'
  ],
  useNotificationSettingsWrite: [
    'clearAppNotificationPolicy',
    'setAppNotificationPolicy',
    'setBadgesEnabled',
    'setDndEnabled',
    'setNotificationSoundEnabled',
    'setToastsEnabled'
  ],
  useNotifications: [
    'clear',
    'clearAll',
    'load',
    'loaded',
    'markRead',
    'notificationsStore',
    'totalUnread',
    'unreadCount'
  ],
  usePagedList: ['hiddenCount', 'loadMore', 'loading', 'offset', 'onScroll', 'reset', 'visible'],
  usePersisted: ['set', 'subscribe', 'update'],
  usePhoneNotification: ['dismissNotification', 'sendNotification', 'toast'],
  useReport: ['submit'],
  useReports: [
    'loadPendingReports',
    'loadReportHistory',
    'pendingReportCount',
    'pendingReports',
    'reopenReport',
    'resolveReport',
    'resolvedReports'
  ],
  useService: ['call', 'id'],
  useSound: ['play'],
  useSourceUrl: ['refreshSourceUrl', 'sourceUrl'],
  useStorage: ['clear', 'getItem', 'markUnsynced', 'removeItem', 'setItem'],
  useStreamerMode: ['revealGeneration', 'setStreamerMode', 'streamerMode'],
  useSystemHardware: [
    'bluetoothEnabled',
    'cellServiceEnabled',
    'charge',
    'isBluetoothDiscoverable',
    // MICA-256.
    'notificationTone',
    'notificationToneChoices',
    'ringMode',
    'ringModeChoices',
    'ringtone',
    'ringtoneChoices',
    'signalLevel',
    'soundMuted',
    'soundVolume',
    'volumeStep',
    'volumeStepChoices'
  ],
  useSystemHardwareWrite: [
    // MICA-256.
    'previewNotificationTone',
    'previewRingtone',
    'setCharge',
    'setNotificationTone',
    'setRingMode',
    'setRingtone',
    'setSignal',
    'setVolume',
    'setVolumeStep',
    'toggleBluetooth',
    'toggleCellService',
    'toggleMute'
  ],
  useTheme: [
    'defaultTheme',
    'isLightMode',
    'sanitizeSeed',
    'schemeStore',
    'seedFromRgbString',
    'themeStore'
  ],
  useThemeWrite: ['resetTheme', 'setThemeMode', 'setThemeSeed'],
  useTimer: ['after', 'clearAll', 'every'],
  useWallpaper: [
    'activeSeed',
    'backgroundForSeed',
    'defaultWallpaper',
    'presets',
    'seedFromImage',
    'wallpaperBackground',
    'wallpaperNeedsContrast',
    'wallpaperStore'
  ],
  useWallpaperWrite: [
    'resetWallpaper',
    'setPresetWallpaper',
    'setWallpaperImage',
    'setWallpaperSeed'
  ]
};

/**
 * MICA-400. What every exported store factory returns, as of `BASELINE_VERSION`.
 *
 * `createCrudStore`'s return gained `error` and nothing froze it: the hook arm reads only
 * `use*` names, and the shape arm reads only published types — `PagedStore` is one, so
 * `createPagedStore`'s `error` was already held through it, but the barrels publish
 * `CrudEvents` and `CrudOptions` and no `CrudStore`. Publishing that type would hold it
 * too, and would also be a new name on the surface forever; this holds it without one.
 *
 * Encoded like `BASELINE_HOOK_RETURNS`, frozen on the same terms, and read the same way
 * from both barrels that publish a factory — `index.ts` and `addon.ts` export the same
 * three — so an add-on is held to it exactly as a core app is. A member present on every
 * overload is what is frozen; see `returnMembers`.
 */
const BASELINE_FACTORY_RETURNS: Record<string, string[]> = {
  createCrudStore: [
    'add',
    'delete',
    'error',
    'load',
    'loaded',
    'patch',
    'set',
    'subscribe',
    'update'
  ],
  createPagedStore: [
    'error',
    'hasMore',
    'insert',
    'load',
    'loadMore',
    'loaded',
    'prepend',
    'remove',
    'replace',
    'subscribe'
  ],
  createReactionStore: ['load', 'subscribe', 'toggle']
};

/**
 * The members the **add-on** barrel's hooks leave out of what `index.ts`'s return, keyed
 * by hook. They were taken off the add-on types on 2026-10-19 in the add-on boundary wave,
 * and the contract stayed at 1 because SDK 1 is unreleased.
 *
 * `addon.ts` re-types thirteen hooks (`host/iframe/addOnHooks.ts`) so that a member the shell
 * refuses a sandboxed frame as "core only" no longer type-checks in an add-on: before that,
 * `useKeybindsWrite().setBinding` compiled in a `core: false` bundle and failed at run time.
 * Each list here is exactly that hook's `CoreOnlyMember` set from `sdk/permissions.ts`.
 *
 * Held to the live checker both ways in `breaks no add-on through the hooks its own barrel
 * types`: the add-on barrel's hook returns what `index.ts`'s does minus this list, no more
 * and no fewer. So this is the frozen add-on surface, written as a difference rather than a
 * second copy of 300 members. Frozen on the same terms as `BASELINE_HOOK_RETURNS`: adding a
 * member here takes it away from every published add-on, which is a `SDK_CONTRACT_VERSION`
 * bump, and taking one out is an addition and breaks nobody.
 *
 * `useAdmin`, `useAppRegistryWrite`, `useBank`, `useKeybindsWrite`, `useLockScreenWrite`,
 * `useNotificationSettingsWrite` and `useReports` lose every member, and a `core: false` manifest may not
 * declare their permissions at all (`ADD_ON_REFUSED_PERMISSIONS`). They stay exported, so
 * an add-on that imported one still compiles until it reaches for a member.
 */
const ADD_ON_HOOK_OMISSIONS: Record<string, string[]> = {
  /**
   * MICA-433, the same terms as the rest: SDK 1 is unreleased, so the contract stays at 1
   * (523c1bbc). `useAdmin` and `useReports` lose everything because `admin` is in
   * `CORE_ONLY_PERMISSIONS`: the moderation queue names
   * reporters and unmasks Dark Chat aliases.
   */
  useAdmin: ['isAdmin', 'refreshAdmin'],
  useAppRegistryWrite: [
    'fetchRemoteCatalog',
    'grantedPermissions',
    'installFromCatalog',
    'recordConsent',
    'refreshUpdates',
    'registerAddOn',
    'registerApp',
    'unregisterApp',
    'updateApp'
  ],
  /**
   * MICA-441, on the terms MICA-433 set for `useAdmin`: SDK 1 is unreleased, so the contract
   * stays at 1 (523c1bbc). `bank` joined `CORE_ONLY_PERMISSIONS`, because a Store add-on
   * could pay any number and settle any bill once the player tapped through its consent
   * sheet. A balance is still `useAccount`'s, which keeps every member.
   */
  useBank: [
    'declineInvoice',
    'fetchInvoices',
    'invoices',
    'invoicesLoaded',
    'payInvoice',
    'sendMoney'
  ],
  // MICA-444: `setIconShape` joins the frame setters, never on the add-on barrel.
  useDisplayWrite: ['setFrame', 'setFrameColor', 'setIconShape'],
  useKeybindsWrite: ['resetBindings', 'setBinding'],
  // MICA-445: `numberFormat` and `setNumberFormat` join `setLocale`, never on the add-on
  // barrel.
  useLocale: ['numberFormat', 'setLocale', 'setNumberFormat'],
  useLockScreenWrite: ['clearPasscode', 'setAutoLockPolicy', 'setPasscode'],
  useMail: ['addReceivedMail'],
  // MICA-521: `buy` moves the player's bank money; the rest of the facet stays an add-on's.
  useMarketplace: ['buy'],
  useMessages: ['addReceivedMessage'],
  useNotificationSettingsWrite: [
    'clearAppNotificationPolicy',
    'setAppNotificationPolicy',
    'setBadgesEnabled',
    'setDndEnabled',
    'setNotificationSoundEnabled',
    'setToastsEnabled'
  ],
  useReports: [
    'loadPendingReports',
    'loadReportHistory',
    'loadReportVersions',
    'pendingReportCount',
    'pendingReports',
    'reopenReport',
    'resolveReport',
    'resolvedReports'
  ],
  useStreamerMode: ['setStreamerMode'],
  useSystemHardwareWrite: [
    'setCharge',
    'setNotificationTone',
    'setRingtone',
    'setSignal',
    'setVolumeStep',
    'toggleBluetooth',
    'toggleCellService',
    'toggleMute'
  ]
};

/**
 * MICA-185. The shape of every published type, frozen: the field names of each object
 * type, and the members of each literal union, in the encoding `shapeMembers` produces —
 * `name` / `name?` for a field, `|value` for a union member.
 *
 * Captured off the **checker**, from the one program the type arm builds, over the types
 * `@mica/sdk` publishes — `index.ts` is the superset and the parity block keeps it so, the
 * same scoping `BASELINE_HOOK_RETURNS` uses and for the same reason. A type absent from
 * this list — `PageReader`, `Translate`, `CancelTimer`, `AppComponent`, `M3Tokens`,
 * `Messages`, `Catalog`, `TranslateParams` — has no fields to freeze (see `shapeMembers`),
 * not a shape nobody looked at; `reads the shape of every published type` below asserts
 * that is why.
 *
 * Frozen on the same terms as everything else here: additions never need writing down,
 * and the only reason to edit a line is a removal, which is a `SDK_CONTRACT_VERSION` bump —
 * `sdk/version.ts` says why a field is a name an add-on compiled against exactly as an
 * export is. `AppPermission`, `AppCapability` and `AppDevice` duplicate the three
 * vocabularies above at the type level, on purpose: the array is what `defineApp` reads at
 * runtime, the union is what an add-on's manifest is typed by, and the `'sound'` break
 * needs both halves gone before it is silent.
 */
const BASELINE_TYPE_SHAPES: Record<string, string[]> = {
  // MICA-410
  AccountMenuAccount: ['avatar?', 'display_name?', 'handle', 'id'],
  AccountMenuAction: ['label', 'onselect', 'testid?', 'tone?'],
  AccountSearchQuery: ['app', 'cursor?', 'limit?', 'q'],
  // MICA-308. `AddonActionName` is left out on purpose: it is `keyof D['actions'] & string`,
  // which this reader resolves to `string`'s own methods — a shape nobody declared.
  AddonErrorAnswer: ['error'],
  AddonServiceDeclaration: ['actions', 'format?', 'id'],
  AppActionOptions: ['error?', 'success?', 'title?'],
  AppCapability: ['|jobs', '|money'],
  AppDevice: ['|phone', '|tablet'],
  AppEvent: ['app', 'at', 'event', 'payload', 'replayed'],
  AppKeybindInput: ['defaultKey', 'id', 'label'],
  AppLevelsConfig: ['appId', 'levels', 'onback?', 'title'],
  // MICA-419 (2026-10-22): `color`, the derived class string, left both manifest shapes and
  // `tile` stopped being optional on the input. Re-frozen under `'1'`, not a bump: SDK 1 is
  // unreleased and nothing outside this repo built against it (see `523c1bbc`).
  AppManifest: [
    'author?',
    'badgeStore?',
    'bundleUrl?',
    'core',
    'defaultProps?',
    'description?',
    'devices?',
    'icon',
    'id',
    'installedAt?',
    'isRemote?',
    'keybinds?',
    'name',
    'networkHosts?',
    'permissions?',
    'preload?',
    'requires?',
    'requiresAdmin?',
    'requiresNetwork?',
    'sdkContract?',
    'services?',
    'tile',
    'updatedAt?',
    'version?',
    'widget?'
  ],
  AppManifestInput: [
    'author?',
    'badgeStore?',
    'bundleUrl?',
    'core',
    'defaultProps?',
    'description?',
    'devices?',
    'icon',
    'id',
    'installedAt?',
    'isRemote?',
    'keybinds?',
    'name?',
    'networkHosts?',
    'permissions?',
    'preload?',
    'requires?',
    'requiresAdmin?',
    'requiresNetwork?',
    'sdkContract?',
    'services?',
    'tile',
    'updatedAt?',
    'version?',
    'widget?'
  ],
  AppPermission: [
    '|account',
    '|admin',
    '|app-events',
    '|app-registry',
    '|app-registry-write',
    '|bank',
    '|call',
    '|camera',
    '|clock',
    '|clock-write',
    '|contacts',
    '|devtools',
    '|display',
    '|display-write',
    '|highscores',
    '|jobs',
    '|keybinds',
    '|keybinds-write',
    '|location',
    '|lock-screen',
    '|lock-screen-write',
    '|mail',
    '|marketplace',
    '|media',
    '|messages',
    '|music',
    '|navigation',
    '|notification-settings',
    '|notification-settings-write',
    '|notifications',
    '|reports',
    '|social',
    '|storage',
    '|system-hardware',
    '|system-hardware-write',
    '|theme',
    '|theme-write',
    '|wallpaper',
    '|wallpaper-write'
  ],
  AppProps: ['onback'],
  AppTile: ['bg', 'fg?'],
  AppUpdate: ['appId', 'availableVersion', 'entry', 'installedVersion', 'kind', 'name'],
  AppUpdateKind: ['|newer', '|unordered'],
  AudibleBroadcast: [
    'attenuation',
    'label',
    'paused',
    'playlistId',
    'source',
    'startAt',
    'startedAt',
    'token',
    'videoId'
  ],
  BankHistory: ['available', 'provider', 'transactions'],
  BankHistorySource: ['available', 'provider'],
  CatalogEntry: [
    'bundleUrl',
    'color',
    'description',
    'devices?',
    'icon?',
    'id',
    'name',
    'networkHosts?',
    'permissions',
    'requires?',
    'requiresNetwork?',
    'sdkContract?',
    'services?',
    'sha256',
    'version'
  ],
  Contact: [
    'avatar?',
    // MICA-433: `citizenid` became optional on Contact, Invoice, Mail and Note, because the
    // server strips it from every reply and the shell strips it again from everything posted
    // to a frame. This is a narrowing for a reader: an add-on that treated the field as a
    // `string` no longer type-checks. The differ strips `?` and does not report it (the
    // stated blind spot above), so it is recorded here. No bump: SDK 1 is unreleased
    // (523c1bbc).
    'citizenid?',
    'created_at',
    'device_id?',
    'email?',
    'favorite',
    'firstname',
    'id',
    'lastname?',
    'phone',
    'ringtone?',
    'status?',
    'updated_at'
  ],
  CreateListingInput: ['attachments', 'description', 'price', 'title'],
  CrudEvents: ['create?', 'list', 'remove?', 'update?'],
  CrudOptions: ['service?', 'sort?', 'validate?'],
  // MICA-390
  DirectMessage: [
    'body',
    'citizenid?',
    'created_at',
    'from_account',
    'id',
    'read_at?',
    'status?',
    'to_account',
    'updated_at'
  ],
  DirectMessageThread: ['display_name', 'handle', 'last', 'peer_account_id', 'unread'],
  Facets: [
    'account',
    'accounts',
    'admin',
    'appAction',
    'appEvents',
    'appLevels',
    'appRegistry',
    'appRegistryWrite',
    'appStorageBytes',
    'bank',
    'call',
    'camera',
    'clearAppStorage',
    'clock',
    'clockWrite',
    'contacts',
    'deepLink',
    'devTools',
    'directMessages',
    'display',
    'displayWrite',
    'highscores',
    'jobs',
    'keybinds',
    'keybindsWrite',
    'lifecycle',
    'locale',
    'location',
    'lockScreen',
    'lockScreenWrite',
    'mail',
    'marketplace',
    'media',
    'messages',
    'music',
    'navigation',
    'notificationSettings',
    'notificationSettingsWrite',
    'notifications',
    'onAppForeground',
    'onAppUnmount',
    'persisted',
    'phoneNotification',
    'report',
    'reports',
    'service',
    'sound',
    'sourceUrl',
    'storage',
    'systemHardware',
    'systemHardwareWrite',
    'theme',
    'themeWrite',
    'timer',
    'wallpaper',
    'wallpaperWrite'
  ],
  FocusTrapOptions: ['enabled?', 'returnFocusTo?'],
  FollowListQuery: ['account_id', 'app', 'cursor?', 'limit?'],
  FollowPage: ['nextCursor', 'rows'],
  Host: ['appId', 'facets', 'permissions', 'require'],
  HostRuntime: ['|browser', '|cef', '|headless'],
  Invoice: [
    'amount',
    'citizenid?', // MICA-433, see Contact.
    'created_at',
    'expires_at',
    'from_label',
    'id',
    'memo',
    'paid_at',
    // MICA-433 took `payee` off the wire type: it was the biller's citizenid, sent to the
    // player being billed. A removal, which would be a bump, but SDK 1 is unreleased and
    // the contract stays at 1 (523c1bbc).
    'resource',
    'society',
    'status',
    'updated_at'
  ],
  InvoiceActionOutcome: ['ok'],
  JobActionOutcome: ['ok'],
  JobLine: ['label', 'number'],
  JobView: [
    'active',
    'grade',
    'gradeLabel',
    'isBoss',
    'label',
    'lines',
    'name',
    'onDuty',
    'salary',
    'societyBalance'
  ],
  KeybindGroup: ['actions', 'ownerId', 'ownerLabel'],
  ListingPage: ['nextCursor', 'rows'],
  Mail: [
    'citizenid?', // MICA-433, see Contact.
    'content',
    'created_at',
    'id',
    'read',
    'sender',
    'sender_address?',
    'status?',
    'subject',
    'updated_at'
  ],
  MusicError: ['code', 'reason'],
  MusicErrorReason: ['|embed-blocked', '|unavailable', '|unplayable'],
  MusicNowPlaying: ['playlistCount', 'playlistIndex', 'title', 'videoId'],
  MusicPosition: ['current', 'duration'],
  MusicRepeat: ['|all', '|off', '|one'],
  MusicSource: ['playlistId', 'videoId'],
  MusicStatus: ['|error', '|idle', '|loading', '|paused', '|playing'],
  NearbyBroadcast: ['label', 'paused', 'playlistId', 'source', 'startedAt', 'token', 'videoId'],
  Note: [
    'citizenid?', // MICA-433, see Contact.
    'content',
    'created_at',
    'device_id?',
    'id',
    'status?',
    'title',
    'updated_at'
  ],
  PagedListOptions: [
    'container?',
    'hasMore?',
    'items',
    'loadOlder?',
    'olderAt?',
    'pageSize?',
    'threshold?'
  ],
  PagedStore: [
    'error',
    'hasMore',
    // MICA-427: a row placed at its sorted position. A widening: no existing use changes.
    'insert',
    'load',
    'loadMore',
    'loaded',
    'prepend',
    'remove',
    'replace',
    'subscribe'
  ],
  PersistedOptions: ['sanitize?', 'sync?'],
  // MICA-294: what `pointerDrag` calls into.
  PointerDragOptions: ['onend?', 'onmove', 'onstart?'],
  QueueEntry: ['error?', 'key', 'playlistId', 'title', 'videoId'],
  ReactionStore: ['load', 'subscribe', 'toggle'],
  ReactionTarget: ['app', 'target_ids', 'target_table'],
  ReactionTransport: ['load', 'react', 'unreact'],
  RecentlyDeletedItem: ['deletedAt', 'id', 'label', 'preview?'],
  ResolvedKeybindAction: [
    'command?',
    'defaultKey',
    'id',
    'label',
    'ownerId',
    'ownerLabel',
    'scope',
    'when?'
  ],
  RunningApp: ['id', 'props'],
  SendMoneyInput: ['amount', 'note?', 'phone'],
  SendMoneyOutcome: ['ok'],
  SendNotificationOptions: ['avatar?', 'duration?', 'message', 'onClick?', 'title?', 'type?'],
  SubmitReportInput: ['category', 'note?', 'targetId', 'targetTable'],
  ThemeMode: ['|dark', '|light'],
  ThemeState: ['mode', 'seed'],
  TimeState: ['hours', 'minutes'],
  ToastMessage: [
    'actions?',
    'app?',
    'avatar?',
    'breakThrough?',
    'deepLink?',
    'duration?',
    'hasReplyInput?',
    'id',
    'message',
    'notificationId?',
    'onClick?',
    'onExpire?',
    'onReply?',
    'persist?',
    'replyPlaceholder?',
    'sender?',
    'source?',
    'title?',
    'type'
  ],
  Transaction: ['amount', 'direction', 'id', 'issuer?', 'message?', 'receiver?', 'time', 'title?'],
  // MICA-339 (owner, 2026-10-08): SDK 1 was unreleased, so these removals stay at version 1
  // rather than bumping.
  UIConversation: [
    'created_at',
    'id',
    'is_group',
    'lastMessage',
    'lastMessageAt',
    'last_message?',
    'name?',
    'participants?',
    'status?',
    'target',
    'targetAvatar?',
    'targetName',
    'unreadCount',
    'unread_count?',
    'updated_at'
  ],
  // MICA-339 (owner, 2026-10-08): SDK 1 was unreleased, so these removals stay at version 1
  // rather than bumping.
  UIMessage: [
    'attachments?',
    'conversation_id',
    'created_at',
    'edited?',
    'external_sender?',
    'id',
    'message',
    'replyToMsg?',
    'reply_to_id?',
    'sender',
    'status?',
    'updated_at'
  ],
  WallpaperPreset: ['id', 'label', 'seed'],
  WallpaperState: ['type'],
  WidgetSize: ['|2x1', '|2x2'],
  // MICA-398: the `@mica/sdk/dev` types, which this arm read nothing of until Crosshair's
  // review of 398. `MountedAddon.calls`'s hook-name parameter is a type this encoding
  // cannot see; `BASELINE_PARAMETER_UNIONS` holds it.
  AddonMockDefinition: ['declaration', 'handlers'],
  AddonMockTools: ['push'],
  MountAddonOptions: ['manifest', 'mock?', 'props?', 'target?'],
  MountedAddon: ['backs', 'calls', 'target', 'tools', 'unmount']
};

/**
 * MICA-398. Each published method whose first parameter is a union of string literals, and
 * that union — read by `literalParameters`, off every entry point.
 *
 * One row today: the hook names `MountedAddon.calls` records, the list Crosshair's review
 * asked to be frozen because `BASELINE_TYPE_SHAPES` sees `calls` as a field name and nothing
 * more. Asserted **literally**, both ways, rather than removal-only: a name dropped refuses
 * every add-on test that passed it, and a name added is a promise that `mountAddon` records
 * that hook, which is a decision this file should see made.
 */
const BASELINE_PARAMETER_UNIONS: Record<string, string[]> = {
  'MountedAddon.calls': [
    'useAppAction',
    'useAppEvents',
    'useLocale',
    'useNotifications',
    'usePhoneNotification',
    'useSound'
  ]
};

/**
 * MICA-460. The signature of every function and hook each published entry point exports, as
 * the checker prints it — parameter types, optionality, type parameters and their constraints,
 * the return type, and every overload in declaration order — in the canonical form
 * `canonicalSignature` describes.
 *
 * ## Why names and shapes were not enough
 *
 * Every arm above stops at a name: an export, a prop, a hook's return member, a type's field.
 * A parameter narrowed from `string` to `'a' | 'b'`, a parameter that became required, a
 * return type that gained `| null` — each keeps every one of those names where it was, passes
 * all of them, and stops an outside add-on compiling at its next build. MICA-449 widened
 * `bootAddOn`'s parameter, which is the safe direction, and showed nothing would have noticed
 * the other one.
 *
 * ## The rules
 *
 * - **Scope** is the four published subpaths, `SUBPATH_OF_ENTRY`'s keys, and nothing else.
 *   `index.ts` is unpublished (`UNPUBLISHED_BY_DESIGN`); a core app that builds against it is
 *   rebuilt with the phone, so `typecheck` already answers for it.
 * - **Every callable value that is not a component**, hooks and plain functions alike. A
 *   component's printed type is Svelte's `Component`, the same for all of them, and its
 *   contract is its props (`BASELINE_PROPS`). A `.svelte.ts` module (`usePagedList`,
 *   `useDeepLink`) is plain TypeScript to the checker and prints like any other file. A named
 *   function exported from a `.svelte` file itself cannot be read: this program sees a `.svelte`
 *   file only through `declare module '*.svelte'`, which has a default and nothing else. No
 *   barrel does that today, and one that did would already fail `classifies value against type
 *   the way the module loader does` by exactly that name.
 * - **Not frozen**, said plainly: a class's constructor (`AppPermissionError`), a method on an
 *   exported object, a store's `subscribe`. Each is a signature an add-on calls; none is a
 *   call signature of an exported value, which is what this reads. Nor is the inside of a
 *   **named type** a signature mentions: `AppManifestInput`, `DeclaredService<D>`,
 *   `Writable<boolean>` print by name, so a change behind the name is seen only as far as
 *   `BASELINE_TYPE_SHAPES` reads field names. A callable type alias (`PageReader`,
 *   `Translate`, `CancelTimer`) is a type, not a value, and stays unfrozen too. An anonymous
 *   type prints in full — a hook's return object with every member's own signature — so a
 *   change to any of those is a changed line here.
 * - **Total, in both directions.** A published function with no row here fails, because an
 *   addition this arm never recorded is one whose later narrowing it would never see — the trap
 *   `BASELINE_EXPORTS` describes for `focusTrap`. A row whose function is no longer exported is
 *   already an `export removed` line, and is not reported a second time.
 * - **Compared as exact text, all overloads at once, in order.** Unlike the arms above, any
 *   change fails, widenings included, because whether a signature change is a widening is a
 *   question about assignability that two strings cannot answer. The failure message carries
 *   the rule for answering it, and only a widening may be accepted here.
 * - **Generics print with their type parameters**, constraints and defaults included, so a
 *   tightened constraint is a changed line. A renamed type parameter or parameter is a changed
 *   line too, and breaks nobody; it is accepted like a widening.
 *
 * The printer is TypeScript 6 through `typescript-ast-parser`, the version an add-on's own
 * `pnpm check` runs: `svelte-check` on `tools/addon-template`'s `typescript` pin, with no
 * native compiler. This package's own `svelte-check` reads it with 7.1 now, but the baseline
 * is the contract as an add-on author's checker reads it, so the template's pin is the one
 * that matters; `prints signatures with the compiler an add-on's check runs` holds the printer
 * to it, and says what to do when one moves.
 *
 * Captured once from the tree at `5e384216`. An entry is edited for a **widening only**, with
 * a comment above it naming the ticket and why every existing call still compiles. A
 * narrowing is never re-frozen here: it is a `SDK_CONTRACT_VERSION` bump, which only the owner
 * makes (`sdk/version.test.ts`).
 */
const BASELINE_SIGNATURES: Record<string, Record<string, string[]>> = {
  '@mica/sdk (add-on bundle)': {
    addonError: ['(message: string) => AddonErrorAnswer'],
    addonOutput: ['<T>() => AddonOutput<T>'],
    appStorageBytes: ['(appId: string) => number'],
    availableLocales: ['() => string[]'],
    bootAddOn: [
      '<M extends Pick<AppManifest, "id">>(manifest: M, App: AppComponent, roots?: BootRoots) => Promise<void>'
    ],
    byNewest: ['<T>(field: keyof T) => (a: T, b: T) => number'],
    clearAppStorage: ['(appId: string) => void'],
    computeThumbnailSize: [
      '(naturalWidth: number, naturalHeight: number) => null | { width: number; height: number; }'
    ],
    createCrudStore: [
      '<const D extends AddonServiceDeclaration, L extends AddonActionName<D>, C extends AddonActionName<D> = never, U extends AddonActionName<D> = never, R extends AddonActionName<D> = never>(declaration: D, events: { list: ListEvent<D, L>; create?: CreateEvent<D, C, ListedRow<D, L>> | undefined; update?: UpdateEvent<D, U, ListedRow<D, L>> | undefined; remove?: RemoveEvent<D, R> | undefined; }, options?: Omit<CrudOptions<ListedRow<D, L>, DraftOf<D, C>>, "service"> | undefined) => { subscribe: (this: void, run: Subscriber<ListedRow<D, L>[]>, invalidate?: (() => void) | undefined) => Unsubscriber; loaded: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; error: { subscribe: (this: void, run: Subscriber<null | string>, invalidate?: (() => void) | undefined) => Unsubscriber; }; load: () => Promise<void>; add: (draft: DraftOf<D, C>) => Promise<ListedRow<D, L>>; update: (row: ListedRow<D, L>) => Promise<void>; delete: (id: number) => Promise<void>; set: (rows: ListedRow<D, L>[]) => void; patch: (id: number, changes: Partial<ListedRow<D, L>>) => void; }',
      '<T extends { id: number; }, TDraft = Omit<T, "id">>(name: string, events: CrudEvents, options?: CrudOptions<T, TDraft> | undefined) => { subscribe: (this: void, run: Subscriber<T[]>, invalidate?: (() => void) | undefined) => Unsubscriber; loaded: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; error: { subscribe: (this: void, run: Subscriber<null | string>, invalidate?: (() => void) | undefined) => Unsubscriber; }; load: () => Promise<void>; add: (draft: TDraft) => Promise<T>; update: (row: T) => Promise<void>; delete: (id: number) => Promise<void>; set: (rows: T[]) => void; patch: (id: number, changes: Partial<T>) => void; }'
    ],
    createPagedStore: [
      '<const D extends AddonServiceDeclaration, A extends AddonActionName<D>>(declaration: D, action: PageEvent<D, A>, options?: undefined | { pageSize?: ("limit" extends Exclude<keyof D["actions"][A]["input"], OptionalKeys<D["actions"][A]["input"]>> | OptionalKeys<D["actions"][A]["input"]> ? number : `\'${A}\' must declare a \'limit\' field to take a pageSize`) | undefined; }) => PagedStore<PageRow<AddonActionOutput<D, A>>>',
      '<T extends { id: number; }>(action: PageReader<T> | string, options?: PagedOptions | undefined) => PagedStore<T>'
    ],
    createReactionStore: ['(transport: ReactionTransport) => ReactionStore'],
    defineAddonService: ['<const D extends AddonServiceDeclaration>(declaration: D) => D'],
    defineApp: ['(manifest: AppManifestInput) => AppManifest'],
    encodeCanvas: ['(canvas: HTMLCanvasElement, quality: number) => string'],
    fade: ['(node: Element, params?: FadeParams | undefined) => TransitionConfig'],
    filterByQuery: [
      '<T>(items: readonly T[], query: string, fields: (item: T) => (null | string | undefined)[]) => T[]'
    ],
    // MICA-427: narrows a moderation push's payload, or returns null. An addition.
    parseModerationEvent: ['(raw: unknown) => ModerationEventPayload | null'],
    flattenTile: ['(tile: AppTile) => string'],
    fly: ['(node: Element, params?: FlyParams | undefined) => TransitionConfig'],
    focusTrap: [
      '(node: HTMLElement, options?: FocusTrapOptions | boolean) => { update(next: FocusTrapOptions | boolean): void; destroy(): void; }'
    ],
    formatCurrency: ['(amount: number) => string'],
    formatDate: ['(isoString?: Date | number | string | undefined) => string'],
    formatDuration: ['(totalSeconds: number) => string'],
    // MICA-445: published with this signature; an addition.
    formatNumber: ['(value: number, decimals?: number | undefined) => string'],
    formatRelativeTime: ['(dateStr: Date | string, t?: Translate | undefined) => string'],
    formatTime: [
      '(isoString?: Date | number | string | undefined, override24Hour?: boolean | undefined) => string'
    ],
    formatTimestamp: ['(timestamp: number) => string'],
    hostRuntime: ['() => HostRuntime'],
    initialsOf: ['(name: null | string | undefined, fallback?: string) => string'],
    isBrowser: ['() => boolean'],
    isRefusal: ['(error: unknown, key?: string | undefined) => error is ServiceRefusal'],
    loadImage: [
      '(src: string, { timeoutMs, crossOrigin }: { timeoutMs: number; crossOrigin?: "anonymous" | "use-credentials" | undefined; }) => Promise<HTMLImageElement>'
    ],
    makeThumbnail: ['(src: string) => Promise<null | string>'],
    measureDragRatio: ['(element: HTMLElement) => number'],
    messageOf: ['(error: unknown, fallback: string) => string'],
    onAppForeground: ['(appId: string, handler: () => void) => () => void'],
    onAppUnmount: ['(handler: () => void) => void'],
    placeholderAvatar: ['(seed: string) => string'],
    placeholderPhoto: ['(seed: string) => string'],
    placeholderPhotos: ['(seed: string, count: number) => string[]'],
    plural: [
      '(key: string, count: number, params?: Readonly<Record<string, number | string>> | undefined) => string'
    ],
    pointerDrag: [
      '(node: HTMLElement, options: PointerDragOptions) => { update(next: PointerDragOptions): void; destroy(): void; }'
    ],
    registerMessages: [
      '(namespace: string, catalog: Readonly<Record<string, Readonly<Record<string, string>>>>) => void'
    ],
    releaseCanvas: ['(canvas: HTMLCanvasElement) => void'],
    renderMarkdown: ['(text: string) => string'],
    sourceUrlForBuild: ['(base?: string) => string'],
    thumbnailFromImage: ['(img: HTMLImageElement) => null | string'],
    tileFromColorClasses: ['(color: string) => AppTile | null'],
    tokenizeRichText: ['(input: string) => RichTextToken[]'],
    useAccount: [
      '() => { myPhoneNumber: Writable<string>; bankBalance: Writable<number>; transactions: Writable<Transaction[]>; transactionsLoaded: Writable<boolean>; historySource: Writable<BankHistorySource>; fetchPhoneNumber: () => Promise<string>; fetchBalance: () => Promise<void>; fetchTransactions: () => Promise<void>; }'
    ],
    useAccounts: [
      '(appId?: string | undefined) => { getMyAccounts: (app: string) => Promise<{ rows: Account[]; limit: number; }>; getAccounts: (query: { app: string; handle?: string | undefined; limit?: number | undefined; }) => Promise<{ rows: Account[]; }>; createAccount: (input: { app: string; handle: string; display_name?: string | undefined; }) => Promise<Account>; updateAccount: (input: { id: number; } & Partial<Account>) => Promise<unknown>; getFollowStats: (input: { app: string; account_id: number; viewer_account_id?: number | undefined; }) => Promise<FollowStats>; getFollowers: (query: FollowListQuery) => Promise<FollowPage>; getFollowing: (query: FollowListQuery) => Promise<FollowPage>; searchAccounts: (query: AccountSearchQuery) => Promise<{ rows: Account[]; nextCursor: null | number; }>; followAccount: (input: { app: string; follower_account_id: number; followee_account_id: number; }) => Promise<unknown>; unfollowAccount: (input: { app: string; follower_account_id: number; followee_account_id: number; }) => Promise<unknown>; blockAccount: (input: { app: string; blocker_account_id: number; blocked_account_id: number; }) => Promise<unknown>; unblockAccount: (input: { app: string; blocker_account_id: number; blocked_account_id: number; }) => Promise<unknown>; getReactionsFor: (target: ReactionTarget) => Promise<Record<number, ReactionSummary>>; reactToTarget: (payload: { app: string; account_id: number; target_table: string; target_id: number; emoji: string; }) => Promise<unknown>; unreactToTarget: (payload: { app: string; account_id: number; target_table: string; target_id: number; emoji: string; }) => Promise<unknown>; }'
    ],
    useAdmin: [
      '() => Omit<{ isAdmin: Writable<boolean>; refreshAdmin: () => Promise<void>; }, "isAdmin" | "refreshAdmin">'
    ],
    useAppAction: [
      '(appId?: string | undefined) => { busy: Writable<boolean>; run: (work: () => unknown, options?: AppActionOptions | undefined) => Promise<boolean>; notify: (n: { type: "error" | "success"; title?: string | undefined; message: string; }) => string; }'
    ],
    useAppEvents: [
      '(appId: string) => { on: <T = Record<string, unknown>>(event: string, handler: (e: AppEvent<T>) => void) => () => void; onAny: (handler: (e: AppEvent<Record<string, unknown>>) => void) => () => void; clear: () => void; }'
    ],
    useAppLevels: [
      '(config: AppLevelsConfig) => { back: () => void; release: () => void; readonly title: string; }'
    ],
    useAppRegistry: [
      '() => { registryStore: { subscribe: (this: void, run: Subscriber<AppManifest[]>, invalidate?: (() => void) | undefined) => Unsubscriber; registerApp: (manifest: AppManifest, component: AppComponent) => void; registerAddOn: (manifest: AppManifest, source?: string | undefined) => void; unregisterApp: (appId: string) => void; getComponent: (appId: string) => AppComponent | undefined; isKnownApp: (appId: string) => boolean; loadComponent: (appId: string) => Promise<AppComponent | undefined>; getAddOnSource: (appId: string) => Promise<string | undefined>; isInstalled: (appId: string) => boolean; getManifest: (appId: string) => AppManifest | undefined; installFromCatalog: (entry: CatalogEntry) => Promise<{ manifest: AppManifest; }>; rehydrateSavedRemoteApps: () => Promise<void>; }; bundledAddOns: AppManifest[]; getFirstBootTime: () => string; updatesStore: Readable<AppUpdate[]>; updateCount: Readable<number>; }'
    ],
    useAppRegistryWrite: [
      '() => Omit<{ refreshUpdates: () => Promise<AppUpdate[]>; fetchRemoteCatalog: () => Promise<{ status: "off"; } | { status: "ok"; entries: CatalogEntry[]; } | { status: "unavailable"; }>; recordConsent: (appId: string, permissions: readonly ("account" | "admin" | "app-events" | "app-registry" | "app-registry-write" | "bank" | "call" | "camera" | "clock" | "clock-write" | "contacts" | "control-center" | "devtools" | "display" | "display-write" | "highscores" | "jobs" | "keybinds" | "keybinds-write" | "location" | "lock-screen" | "lock-screen-write" | "mail" | "marketplace" | "media" | "messages" | "music" | "navigation" | "notification-settings" | "notification-settings-write" | "notifications" | "reports" | "search" | "social" | "storage" | "system-hardware" | "system-hardware-write" | "theme" | "theme-write" | "wallpaper" | "wallpaper-write")[]) => void; grantedPermissions: (appId: string) => readonly ("account" | "admin" | "app-events" | "app-registry" | "app-registry-write" | "bank" | "call" | "camera" | "clock" | "clock-write" | "contacts" | "control-center" | "devtools" | "display" | "display-write" | "highscores" | "jobs" | "keybinds" | "keybinds-write" | "location" | "lock-screen" | "lock-screen-write" | "mail" | "marketplace" | "media" | "messages" | "music" | "navigation" | "notification-settings" | "notification-settings-write" | "notifications" | "reports" | "search" | "social" | "storage" | "system-hardware" | "system-hardware-write" | "theme" | "theme-write" | "wallpaper" | "wallpaper-write")[] | undefined; updateApp: (appId: string) => Promise<AppManifest>; installFromCatalog: (entry: CatalogEntry) => Promise<{ manifest: AppManifest; }>; registerApp: (manifest: AppManifest, component: AppComponent) => void; registerAddOn: (manifest: AppManifest, source?: string | undefined) => void; unregisterApp: (appId: string) => void; }, "fetchRemoteCatalog" | "grantedPermissions" | "installFromCatalog" | "recordConsent" | "refreshUpdates" | "registerAddOn" | "registerApp" | "unregisterApp" | "updateApp">'
    ],
    useAppVisible: ['(appId: string) => Readable<boolean>'],
    useBank: [
      '() => Omit<{ sendMoney: (input: SendMoneyInput) => Promise<SendMoneyOutcome>; invoices: Writable<Invoice[]>; invoicesLoaded: Writable<boolean>; fetchInvoices: () => Promise<void>; payInvoice: (id: number) => Promise<InvoiceActionOutcome>; declineInvoice: (id: number) => Promise<InvoiceActionOutcome>; }, "declineInvoice" | "fetchInvoices" | "invoices" | "invoicesLoaded" | "payInvoice" | "sendMoney">'
    ],
    useCall: [
      '() => { callStore: { subscribe: (this: void, run: Subscriber<CallState>, invalidate?: (() => void) | undefined) => Unsubscriber; startCall: (number: string, name?: string | undefined) => Promise<void>; endCall: () => Promise<void>; answerCall: () => Promise<void>; toggleMute: () => Promise<void>; toggleSpeaker: () => Promise<void>; setIncoming: (number: string, name?: string | undefined) => void; setStatus: (status: CallStatus) => void; }; startCall: (number: string, name?: string | undefined) => Promise<void>; endCall: () => Promise<void>; answerCall: () => Promise<void>; toggleSpeaker: () => Promise<void>; callLog: Writable<PhoneCallLogEntry[]>; loadCallLog: () => Promise<void>; }'
    ],
    useCamera: [
      '() => { isTakingPhoto: Writable<boolean>; isPreviewingPhoto: Writable<boolean>; }'
    ],
    useClock: [
      '() => { time: Writable<TimeState>; is24Hour: Writable<boolean>; formattedTime: Readable<string>; }'
    ],
    useClockWrite: ['() => { setIs24Hour: (value: boolean) => void; }'],
    useContacts: [
      '() => { contactsStore: { share: (payload: Partial<Contact> & { name?: string | undefined; phone: string; }) => Promise<void>; getDeleted: () => Promise<Contact[]>; restore: (id: number) => Promise<boolean>; subscribe: (this: void, run: Subscriber<Contact[]>, invalidate?: (() => void) | undefined) => Unsubscriber; loaded: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; load: () => Promise<void>; add: (draft: Omit<Contact, "citizenid" | "created_at" | "id" | "updated_at">) => Promise<Contact>; update: (row: Contact) => Promise<void>; delete: (id: number) => Promise<void>; set: (rows: Contact[]) => void; patch: (id: number, changes: Partial<Contact>) => void; }; favoriteContacts: Readable<Contact[]>; addContact: (firstname: string, phone: string, lastname?: string | undefined, avatar?: string | undefined, favorite?: boolean | undefined) => Promise<Contact>; shareContact: (firstname: string, phone: string, lastname?: string | undefined) => Promise<void>; getDeletedContacts: () => Promise<Contact[]>; restoreContact: (id: number) => Promise<boolean>; }'
    ],
    useControlCenter: ['(appId: string) => ControlCenter'],
    useDeepLink: ['(appId: string, handle: () => boolean) => void'],
    useDevTools: [
      '() => { devToolsUnlocked: Writable<boolean>; unlock: () => void; lock: () => void; }'
    ],
    useDirectMessages: [
      '(appId: string) => { threads: () => Promise<DirectMessageThread[]>; thread: (query: { account_id: number; peer_account_id: number; cursor?: null | number | undefined; limit?: number | undefined; }) => Promise<{ rows: DirectMessage[]; nextCursor: null | number; }>; send: (input: { account_id: number; peer_account_id: number; body: string; }) => Promise<DirectMessage>; markRead: (input: { account_id: number; peer_account_id: number; }) => Promise<boolean>; }'
    ],
    useDisplay: [
      '() => { device: Readable<"phone" | "tablet">; frame: Readable<{ width: number; height: number; }>; displaySize: Writable<number>; displaySizeDefault: number; phoneScale: Readable<number>; phoneBox: Readable<{ width: number; height: number; }>; isSizeLimited: Readable<boolean>; motionPreference: Writable<MotionPreference>; motionPreferenceDefault: MotionPreference; reducedMotion: Readable<boolean>; homeGridColumns: Writable<number>; homeGridRows: Writable<number>; homeGridColumnsDefault: number; homeGridColumnsMin: number; homeGridColumnsMax: number; homeGridRowsDefault: number; homeGridRowsMin: number; homeGridRowsMax: number; }'
    ],
    // MICA-444: cosmetic. `setIconShape` is added to the object and omitted from it again,
    // so what an add-on can name is exactly what it was and every call still compiles.
    useDisplayWrite: [
      '() => Omit<{ setDisplaySize: (size: number) => void; setFrame: (id: string) => void; setFrameColor: (id: string) => void; setIconShape: (shape: string) => void; setMotionPreference: (preference: MotionPreference) => void; setHomeGridSize: (columns: number, rows: number) => void; }, "setFrame" | "setFrameColor" | "setIconShape">'
    ],
    useHighscores: [
      '() => { submitScore: (app: string, score: number) => Promise<void>; getLeaderboard: (app: string) => Promise<LeaderboardEntry[]>; }'
    ],
    useJobs: [
      '() => { jobs: Writable<JobView[]>; jobsLoaded: Writable<boolean>; fetchJobs: () => Promise<void>; setActiveJob: (name: string) => Promise<JobActionOutcome>; setDuty: (name: string, onDuty: boolean) => Promise<JobActionOutcome>; }'
    ],
    useKeybinds: [
      '() => { onKeybind: (actionId: string, handler: () => void, appId?: string | undefined) => () => void; bindings: Readable<Record<string, string>>; groups: Readable<KeybindGroup[]>; findConflict: (actionId: string, key: string) => KeybindAction | undefined; }'
    ],
    useKeybindsWrite: [
      '() => Omit<{ setBinding: (actionId: string, key: string) => void; resetBindings: () => void; }, "resetBindings" | "setBinding">'
    ],
    // MICA-445: cosmetic, on the same terms — `numberFormat` and `setNumberFormat` are added
    // and omitted again.
    useLocale: [
      '() => Omit<{ locale: Readable<string>; setLocale: (next: string) => void; numberFormat: Readable<string>; setNumberFormat: (next: string) => void; t: Readable<Translate>; plural: (key: string, count: number, params?: Readonly<Record<string, number | string>> | undefined) => string; availableLocales: () => string[]; }, "numberFormat" | "setLocale" | "setNumberFormat">'
    ],
    useLocation: [
      '() => { shareLocation: () => Promise<{ id: number; media: MediaPreview; }>; setWaypoint: (x: number, y: number) => Promise<void>; }'
    ],
    useLockScreen: [
      '() => { hasPasscode: Writable<boolean>; autoLockPolicy: Writable<AutoLockPolicy>; autoLockPolicyChoices: Readable<readonly AutoLockPolicyChoice[]>; }'
    ],
    useLockScreenWrite: [
      '() => Omit<{ setAutoLockPolicy: (policy: AutoLockPolicy) => void; setPasscode: (digits: string) => Promise<void>; clearPasscode: () => Promise<void>; }, "clearPasscode" | "setAutoLockPolicy" | "setPasscode">'
    ],
    useMail: [
      '() => Omit<{ mailStore: { markAsRead: (id: number) => Promise<void>; archive: (id: number, archive?: boolean | undefined) => Promise<void>; addReceivedMail: (incoming: Mail) => void; subscribe: (this: void, run: Subscriber<Mail[]>, invalidate?: (() => void) | undefined) => Unsubscriber; loaded: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; load: () => Promise<void>; add: (draft: Omit<Mail, "id">) => Promise<Mail>; update: (row: Mail) => Promise<void>; delete: (id: number) => Promise<void>; set: (rows: Mail[]) => void; patch: (id: number, changes: Partial<Mail>) => void; }; unreadMailCount: Readable<number>; deleteMail: (id: number) => Promise<void>; markAsRead: (id: number) => Promise<void>; archiveMail: (id: number, archiveState?: boolean | undefined) => Promise<void>; addReceivedMail: (newMail: Mail) => void; }, "addReceivedMail">'
    ],
    // MICA-521: cosmetic, on MICA-444's terms — core-only `buy` is added to the object and
    // omitted from it again, so what an add-on can name is exactly what it was and every
    // call still compiles.
    useMarketplace: [
      '() => Omit<{ feedStore: Writable<ListingPage>; mineStore: Writable<ListingPage>; loadFeed: () => Promise<void>; searchListings: (q: string) => Promise<ListingPage>; loadMine: () => Promise<void>; viewListing: (id: number) => Promise<(Listing & { contactPhone: null | string; isOwn: boolean; }) | null>; postListing: (input: CreateListingInput) => Promise<Listing>; buy: (id: number, price: number) => Promise<BuyListingOutcome>; markSold: (id: number) => Promise<boolean>; removeListing: (id: number) => Promise<boolean>; }, "buy">'
    ],
    useMedia: [
      '() => { media: { full: (mediaId: number) => Promise<MediaItem>; hydrate: (item: MediaPreview) => void; receive: (mediaId?: number | undefined) => Promise<void>; load: (filter?: Record<string, unknown> | undefined) => Promise<void>; add: (draft: Omit<MediaItem, "citizenid" | "created_at" | "id" | "updated_at">) => Promise<MediaItem>; setThumbnail: (mediaId: number, thumbnail: string) => Promise<boolean>; delete: (mediaId: number) => Promise<void>; dropNearby: (mediaId: number) => Promise<{ count: number; }>; shareLocation: () => Promise<{ id: number; media: MediaPreview; }>; setWaypoint: (x: number, y: number) => Promise<void>; getDeleted: () => Promise<DeletedMediaItem[]>; restore: (mediaId: number) => Promise<boolean>; loaded: Readable<boolean>; hasMore: Readable<boolean>; loadMore(): Promise<boolean>; prepend(row: MediaItem): void; replace(row: MediaItem): void; remove(id: number): void; subscribe(this: void, run: Subscriber<MediaItem[]>, invalidate?: (() => void) | undefined): Unsubscriber; }; capturePhoto: (data: string, thumbnail?: string | undefined) => Promise<MediaItem>; deletePhoto: (id: number) => Promise<void>; dropNearby: (mediaId: number) => Promise<{ count: number; }>; fullMedia: (mediaId: number) => Promise<MediaItem>; getDeletedMedia: () => Promise<DeletedMediaItem[]>; restoreMedia: (mediaId: number) => Promise<boolean>; }'
    ],
    useMessages: [
      '() => Omit<{ conversationsStore: { subscribe: (this: void, run: Subscriber<UIConversation[]>, invalidate?: (() => void) | undefined) => Unsubscriber; loaded: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; hasMore: { subscribe: (this: void, run: Subscriber<boolean>, invalidate?: (() => void) | undefined) => Unsubscriber; }; messages: { subscribe: (this: void, run: Subscriber<Record<number, UIMessage[]>>, invalidate?: (() => void) | undefined) => Unsubscriber; }; activeConversationId: { subscribe: (this: void, run: Subscriber<null | number>, invalidate?: (() => void) | undefined) => Unsubscriber; }; setActiveConversationId: (id: null | number) => void; loadConversations: () => Promise<void>; loadMoreConversations: () => Promise<boolean>; loadMessages: (conversationId: number) => Promise<void>; hasOlderMessages: { subscribe: (this: void, run: Subscriber<Record<number, boolean>>, invalidate?: (() => void) | undefined) => Unsubscriber; }; loadOlderMessages: (conversationId: number) => Promise<boolean>; sendMessage: (conversationId: number, message: string, attachments?: undefined | { photo_id: number; attachment?: string | undefined; }[], replyToId?: null | number | undefined) => Promise<Message | null>; editMessage: (conversationId: number, messageId: number, message: string) => Promise<null | { message: string; edited?: boolean | undefined; }>; deleteMessage: (conversationId: number, messageId: number) => Promise<boolean>; startConversation: (phone: string, isGroup?: boolean | undefined) => Promise<UIConversation | null>; markAsRead: (conversationId: number) => Promise<void>; archiveConversation: (conversationId: number, archive?: boolean | undefined) => Promise<void>; deleteConversation: (conversationId: number) => Promise<void>; renameConversation: (conversationId: number, name: string) => Promise<void>; addReceivedMessage: (incoming: IncomingMessage) => void; }; unreadMessagesCount: Readable<number>; sendMessage: (conversationId: number, text: string) => Promise<Message | null>; addReceivedMessage: (message: IncomingMessage) => void; startText: (phone: string) => void; messageReactions: ReactionStore; loadMessageReactions: (ids: number[]) => Promise<void>; toggleMessageReaction: (messageId: number, emoji: string) => Promise<void>; }, "addReceivedMessage">'
    ],
    useMusic: [
      '() => { musicSource: Readable<MusicSource | null>; musicQueue: Readable<QueueEntry[]>; musicIndex: Readable<number>; musicNowPlaying: Readable<MusicNowPlaying | null>; musicError: Readable<MusicError | null>; musicPosition: Readable<MusicPosition>; musicRepeat: Readable<MusicRepeat>; musicShuffle: Readable<boolean>; musicHasNext: Readable<boolean>; musicHasPrevious: Readable<boolean>; musicStatus: Readable<MusicStatus>; musicVolume: Writable<number>; musicMuted: Writable<boolean>; canPlay: (input: string) => boolean; playSource: (input: string) => void; enqueue: (input: string) => void; playQueueIndex: (index: number) => void; removeFromQueue: (key: string) => void; clearQueue: () => void; nextTrack: () => void; previousTrack: () => void; seekMusic: (to: number) => void; cycleRepeat: () => void; setRepeat: (mode: MusicRepeat) => void; toggleShuffle: () => void; thumbnailUrlFor: (videoId: null | string | undefined) => null | string; describeMusicError: (reason: MusicErrorReason, translate?: Translate) => string; pauseMusic: () => void; resumeMusic: () => void; stopMusic: () => void; setMusicVolume: (value: number) => void; setMusicMuted: (muted: boolean) => void; toggleMusicMute: () => void; nearbyBroadcasts: Readable<NearbyBroadcast[]>; audibleBroadcasts: Readable<AudibleBroadcast[]>; maxAudibleBroadcasts: number; mutedBroadcasters: Readable<string[]>; muteAllNearby: Readable<boolean>; muteBroadcaster: (token: string) => void; unmuteBroadcaster: (token: string) => void; toggleBroadcasterMute: (token: string) => void; clearMutedBroadcasters: () => void; setMuteAllNearby: (on: boolean) => void; toggleMuteAllNearby: () => void; }'
    ],
    useNavigation: [
      '() => { currentApp: Writable<RunningApp>; openApp: (appName: string, props?: Record<string, unknown> | undefined) => void; goHome: () => void; closePhone: () => void; }'
    ],
    useNotifications: [
      '(appId?: string | undefined) => { notificationsStore: Readable<NotificationItem[]>; unreadCount: Readable<number>; totalUnread: Readable<number>; loaded: Writable<boolean>; load: () => Promise<void>; markRead: (ids: number[]) => Promise<void>; clear: (ids: number[]) => Promise<void>; clearAll: (targetAppId?: string | undefined) => Promise<void>; }'
    ],
    useNotificationSettings: [
      '() => { toastsEnabled: Writable<boolean>; notificationSoundEnabled: Writable<boolean>; badgesEnabled: Writable<boolean>; dndEnabled: Writable<boolean>; appNotificationPolicies: Writable<{ [x: string]: AppNotificationPolicy; }>; customisedNotificationApps: Readable<string[]>; appPolicyStore: (appId: string) => Readable<AppNotificationPolicy>; }'
    ],
    useNotificationSettingsWrite: [
      '() => Omit<{ setToastsEnabled: (value: boolean) => void; setNotificationSoundEnabled: (value: boolean) => void; setBadgesEnabled: (value: boolean) => void; setDndEnabled: (value: boolean) => void; setAppNotificationPolicy: (appId: string, patch: Partial<AppNotificationPolicy>) => void; clearAppNotificationPolicy: (appId: string) => void; }, "clearAppNotificationPolicy" | "setAppNotificationPolicy" | "setBadgesEnabled" | "setDndEnabled" | "setNotificationSoundEnabled" | "setToastsEnabled">'
    ],
    usePagedList: [
      '<T>(options: PagedListOptions<T>) => { readonly visible: T[]; readonly hiddenCount: number; readonly offset: number; readonly loading: boolean; loadMore: () => Promise<void>; onScroll: (event: Event) => void; reset: () => void; }'
    ],
    usePersisted: [
      '<T>(appId: string, key: string, initial: T, options?: PersistedOptions<T>) => Writable<T>'
    ],
    usePhoneNotification: [
      '(appId?: string | undefined) => { sendNotification: (options: SendNotificationOptions) => string; dismissNotification: (id: string) => void; toast: { subscribe: (this: void, run: Subscriber<ToastMessage[]>, invalidate?: (() => void) | undefined) => Unsubscriber; show: (options: Partial<ToastMessage> & { message: string; soundHandled?: boolean | undefined; }) => string; dismiss: (id: string) => void; archive: (id: string) => Promise<void>; pauseDismiss: (id: string) => void; resumeDismiss: (id: string, delay?: number | undefined) => void; clear: () => void; showIncomingMessage: (options: { sender: string; message: string; avatar?: string | undefined; onReply: (replyText: string) => Promise<void> | void; onClick?: (() => Promise<void> | void) | undefined; }) => string; showContactShare: (options: { name: string; phone: string; avatar?: string | undefined; senderLabel: string; onAccept: () => Promise<void> | void; onDecline?: (() => Promise<void> | void) | undefined; onClick?: (() => Promise<void> | void) | undefined; }) => string; showCall: (options: { name?: string | undefined; number: string; breakThrough?: boolean | undefined; onAccept: () => Promise<void> | void; onDecline?: (() => Promise<void> | void) | undefined; onExpire?: (() => Promise<void> | void) | undefined; }) => string; showMail: (options: { sender: string; subject: string; onClick?: (() => void) | undefined; }) => string; }; }'
    ],
    useReport: ['() => { submit: (input: SubmitReportInput) => Promise<void>; }'],
    useReports: [
      '() => Omit<{ pendingReports: Writable<Report[]>; resolvedReports: Writable<Report[]>; pendingReportCount: Readable<number>; loadPendingReports: () => Promise<void>; loadReportHistory: () => Promise<void>; resolveReport: (id: number, action: "dismiss" | "moderate") => Promise<void>; reopenReport: (id: number) => Promise<void>; loadReportVersions: (id: number) => Promise<ObjectOutput<{ id: MicaSchema<number>; reason: MicaSchema<"edit" | "handover" | "rejoin" | "rename" | "revive">; replaced_at: MicaSchema<string>; written_at: MicaSchema<null | string>; by_owner: MicaSchema<boolean | null>; values: MicaSchema<ObjectOutput<{ column: MicaSchema<string>; value: MicaSchema<null | string>; }>[]>; }>[]>; }, "loadPendingReports" | "loadReportHistory" | "loadReportVersions" | "pendingReportCount" | "pendingReports" | "reopenReport" | "resolveReport" | "resolvedReports">'
    ],
    useScrollDetect: ['(setter: (scrolled: boolean) => void, threshold?: number) => void'],
    useSearchProvider: ['(appId: string, search: (needle: string) => ProvidedHit[]) => () => void'],
    useService: [
      '<const D extends AddonServiceDeclaration>(declaration: D) => DeclaredService<D>',
      '(serviceId: string) => { id: string; call: <T = unknown>(action: string, data?: unknown, defaultValue?: T | undefined) => Promise<T>; }'
    ],
    useSound: ['() => { play: (effect: SoundEffect) => void; }'],
    useSourceUrl: ['() => { sourceUrl: Writable<string>; refreshSourceUrl: () => Promise<void>; }'],
    useStorage: [
      '(appId: string) => { getItem: <T = unknown>(key: string, defaultValue?: T | undefined) => T | null; setItem: <T = unknown>(key: string, value: T) => void; removeItem: (key: string) => void; markUnsynced: (key: string) => void; clear: () => void; }'
    ],
    useStreamerMode: [
      '() => Omit<{ streamerMode: Readable<boolean>; revealGeneration: Readable<number>; setStreamerMode: (on: boolean) => void; }, "setStreamerMode">'
    ],
    useSystemHardware: [
      '() => { charge: Writable<number>; signalLevel: Writable<number>; cellServiceEnabled: Writable<boolean>; bluetoothEnabled: Writable<boolean>; isBluetoothDiscoverable: Readable<boolean>; soundVolume: Writable<number>; soundMuted: Writable<boolean>; volumeStep: Writable<number>; volumeStepChoices: readonly [ 1, 2, 5, 10, 20 ]; ringMode: Writable<RingMode>; ringModeChoices: Readable<readonly RingModeChoice[]>; ringtone: Writable<string>; ringtoneChoices: Readable<readonly RingtoneOption[]>; notificationTone: Writable<string>; notificationToneChoices: Readable<readonly RingtoneOption[]>; }'
    ],
    useSystemHardwareWrite: [
      '() => Omit<{ setCharge: (level: number) => void; setSignal: (level: number) => void; toggleCellService: () => void; toggleBluetooth: () => void; setVolume: (val: number) => void; toggleMute: () => void; setVolumeStep: (percent: number) => void; setRingMode: (mode: RingMode) => void; setRingtone: (id: string) => void; previewRingtone: (id: string) => void; setNotificationTone: (id: string) => void; previewNotificationTone: (id: string) => void; }, "setCharge" | "setNotificationTone" | "setRingtone" | "setSignal" | "setVolumeStep" | "toggleBluetooth" | "toggleCellService" | "toggleMute">'
    ],
    useTheme: [
      '() => { themeStore: Writable<ThemeState>; schemeStore: Readable<M3Tokens>; isLightMode: Readable<boolean>; defaultTheme: ThemeState; seedFromRgbString: (value: string) => null | string; sanitizeSeed: (value: unknown) => string; }'
    ],
    useThemeWrite: [
      '() => { setThemeSeed: (seed: string) => void; setThemeMode: (mode: ThemeMode) => void; resetTheme: () => void; }'
    ],
    useTimer: [
      '() => { after: (ms: number, handler: () => void) => CancelTimer; every: (ms: number, handler: () => void) => CancelTimer; clearAll: () => void; }'
    ],
    useWallpaper: [
      '() => { wallpaperStore: Writable<WallpaperState>; wallpaperBackground: Readable<string>; wallpaperNeedsContrast: Readable<boolean>; activeSeed: Readable<string>; backgroundForSeed: (seed: string, mode: ThemeMode) => string; seedFromImage: (source: string) => Promise<null | string>; presets: readonly WallpaperPreset[]; defaultWallpaper: WallpaperState; }'
    ],
    useWallpaperWrite: [
      '() => { setWallpaperSeed: (seed: string) => void; setPresetWallpaper: (preset: WallpaperPreset) => void; setWallpaperImage: (image: string, seed?: string | undefined) => void; resetWallpaper: () => void; }'
    ]
  },
  '@mica/sdk/app': {
    defineApp: ['(manifest: AppManifestInput) => AppManifest'],
    lazyBadge: ['(compose: () => Promise<Readable<number>> | Readable<number>) => Readable<number>']
  },
  '@mica/sdk/core': {
    backgroundForScheme: ['(tokens: M3Tokens) => string'],
    buildSchemes: ['(seedHex: string) => { light: M3Tokens; dark: M3Tokens; }'],
    cssVarBlock: ['(tokens: M3Tokens) => string'],
    sanitizeSeed: ['(value: unknown) => string'],
    seedFromRgbString: ['(value: string) => null | string'],
    useCapabilities: ['() => Readable<CapabilityAnswer> & CapabilityAnswer'],
    useCaptureZoomBoost: ['() => Writable<boolean>'],
    useNuiBridge: [
      '() => { fetchNui: <T = unknown>(eventName: string, data?: unknown, options?: undefined | { defaultValue?: T | undefined; }) => Promise<T>; useNuiEvent: <T = unknown>(action: string, handler: (data: T) => void) => () => void; }'
    ]
  },
  '@mica/sdk/dev': {
    defineAddonMock: [
      '<const D extends AddonServiceDeclaration>(declaration: D, handlers: (tools: AddonMockTools) => AddonHandlers<D>) => AddonMockDefinition<D>'
    ],
    installAddonMock: [
      '<D extends AddonServiceDeclaration>(mock: AddonMockDefinition<D>, manifest: ServiceOwner) => AddonMockTools'
    ],
    // MICA-398: published with this signature; an addition, so every existing call compiles.
    mountAddon: [
      '<D extends AddonServiceDeclaration>(App: AppComponent, options: MountAddonOptions<D>) => MountedAddon'
    ]
  }
};

// ---------------------------------------------------------------------------
// The difference that matters
// ---------------------------------------------------------------------------

/** One way the live surface would break something already written against the baseline. */
interface Break {
  /**
   * `'@mica/sdk'` for an export or a type, the component name for a prop, the hook name
   * for a return member.
   */
  where: string;
  what: string;
  kind:
    | 'export removed'
    | 'type export removed'
    | 'prop removed'
    | 'prop lost its default'
    | 'shape could not be read'
    | 'vocabulary member removed'
    | 'hook return member removed'
    | 'hook return member became optional'
    | 'factory return member removed'
    | 'factory return member became optional'
    | 'type field removed'
    | 'type field became optional'
    | 'type field became required'
    | 'type union member removed';
}

/**
 * A prop list keyed by the name a caller writes, valued by whether the component supplies
 * a default for it. Splitting the two apart is what lets the differ tell a prop that
 * vanished from one that merely stopped being optional — and keeps a prop that *gained* a
 * default from reading as a removal, which is a widening and breaks nobody.
 */
const defaults = (props: string[]): Map<string, boolean> =>
  new Map(props.map((p) => [p.replace(/\?$/, ''), p.endsWith('?')]));

/**
 * Every breaking difference between the live surface and the frozen one.
 *
 * Pure, so the probes at the bottom can drive it with input this repo does not have.
 */
interface Surface {
  exports: Record<string, string[]>;
  props: Record<string, string[]>;
  /** Optional so the probes below can name only the axis they are exercising. */
  vocabularies?: Record<string, string[]>;
  /** Type-only exports, keyed by entry point. Optional on the same terms. */
  types?: Record<string, string[]>;
  /** What each exported hook returns, keyed by hook name. Optional on the same terms. */
  hooks?: Record<string, string[]>;
  /** What each exported `create*` factory returns (MICA-400). Optional on the same terms. */
  factories?: Record<string, string[]>;
  /** The shape of each exported type, keyed by type name. Optional on the same terms. */
  shapes?: Record<string, string[]>;
}

/**
 * A member list keyed by the name a reader writes, valued by whether it is optional — the
 * `defaults()` treatment for a return object or a type's fields, so the differ can tell a
 * member that went away from one that merely changed optionality (MICA-434).
 */
const optionality = (members: string[]): Map<string, boolean> =>
  new Map(members.map((m) => [m.replace(/\?$/, ''), m.endsWith('?')]));

/**
 * What a hook or a factory returns, frozen against what it returns now.
 *
 * Removal-only in spirit, like every other arm: an added member breaks nobody. One change
 * of optionality is a break too, and it is the one direction a returned object has — a
 * member going **required to optional** hands every add-on that destructured it a
 * `T | undefined` it never checked (MICA-434). The reverse narrows what the caller is given
 * to something it already handled, so it is a widening and passes.
 *
 * A name that is gone entirely is already an `export removed` line. One still exported
 * whose return shape came back unreadable is a parse that went blind, and skipping it is
 * the fail-open AGENTS.md names — so it is reported, which is also what fires when a hook or
 * factory stops returning an object at all.
 */
const returnBreaks = (
  live: Surface,
  now: Record<string, string[]> | undefined,
  frozen: Record<string, string[]> | undefined,
  kind: 'hook' | 'factory'
): Break[] => {
  const breaks: Break[] = [];
  for (const [name, members] of Object.entries(frozen ?? {})) {
    if (!(name in (now ?? {}))) {
      const stillExported = Object.values(live.exports).some((names) => names.includes(name));
      if (stillExported) {
        breaks.push({ where: name, what: 'what it returns', kind: 'shape could not be read' });
      }
      continue;
    }
    const current = optionality(now?.[name] ?? []);
    for (const [member, wasOptional] of optionality(members)) {
      const isOptional = current.get(member);
      if (isOptional === undefined) {
        breaks.push({
          where: name,
          what: wasOptional ? `${member}?` : member,
          kind: `${kind} return member removed`
        });
      } else if (isOptional && !wasOptional) {
        breaks.push({ where: name, what: member, kind: `${kind} return member became optional` });
      }
    }
  }
  return breaks;
};

const breakingChanges = (live: Surface, baseline: Surface): Break[] => {
  const breaks: Break[] = [];

  for (const [entry, names] of Object.entries(baseline.exports)) {
    const now = new Set(live.exports[entry] ?? []);
    for (const name of names) {
      if (!now.has(name)) breaks.push({ where: entry, what: name, kind: 'export removed' });
    }
  }

  for (const [entry, names] of Object.entries(baseline.types ?? {})) {
    // No empty-means-skip escape here, unlike the vocabulary arm below. A vocabulary that
    // vanished is already an `export removed` line; an entry point whose type list came back
    // empty is either a real wipe of every published type or an arm that stopped resolving,
    // and both of those must be loud.
    const now = new Set(live.types?.[entry] ?? []);
    for (const name of names) {
      if (!now.has(name)) breaks.push({ where: entry, what: name, kind: 'type export removed' });
    }
  }

  for (const [component, props] of Object.entries(baseline.props)) {
    if (!(component in live.props)) {
      // A component that is gone entirely is already reported as a removed export; listing
      // each of its props again would bury that one line under twenty. But one that is
      // *still exported* and has no parsed shape is a different animal: the parse went
      // blind, and skipping it would leave its props unchecked without a word. That is the
      // fail-open shape AGENTS.md names, so it is reported instead.
      const stillExported = Object.values(live.exports).some((names) => names.includes(component));
      if (stillExported) {
        breaks.push({ where: component, what: 'its props', kind: 'shape could not be read' });
      }
      continue;
    }
    const now = defaults(live.props[component]);
    for (const [name, hadDefault] of defaults(props)) {
      if (!now.has(name)) {
        breaks.push({
          where: component,
          what: hadDefault ? `${name}?` : name,
          kind: 'prop removed'
        });
      } else if (hadDefault && !now.get(name)) {
        // The other direction — a prop that gains a default — widens what callers may
        // omit and breaks nobody, so it is deliberately not reported.
        breaks.push({ where: component, what: name, kind: 'prop lost its default' });
      }
    }
  }

  for (const [name, members] of Object.entries(baseline.vocabularies ?? {})) {
    // A vocabulary that vanished entirely is already an `export removed` line above.
    const now = new Set(live.vocabularies?.[name] ?? []);
    if (now.size === 0) continue;
    for (const member of members) {
      if (!now.has(member)) {
        breaks.push({ where: name, what: member, kind: 'vocabulary member removed' });
      }
    }
  }

  // MICA-188. Every arm above this one reads the surface at the module boundary and
  // stops: a name is there or it is not, a prop is there or it is not. `useTheme()` going
  // from `{ theme, setTheme }` to `{ theme }` moves no name, no type and no prop — the
  // hook is still exported, still a function, still returns an object — and every add-on
  // that destructured `setTheme` gets `undefined` and calls it. MICA-127 was that,
  // exactly, and nothing in this file would have said a word.
  //
  // Removal-only, like every other arm: an added member breaks nobody, and this gate is on
  // record (see the header) that a gate demanding paperwork for a widening is a gate
  // somebody switches off. One thing it therefore does not see, said plainly: a member
  // that stays but changes type. A member going required to optional is reported since
  // MICA-434 — see `returnBreaks`.
  breaks.push(...returnBreaks(live, live.hooks, baseline.hooks, 'hook'));
  // MICA-400. The same reading, for a factory. `createCrudStore` hands back a store an
  // add-on destructures exactly as it destructures a hook — `const { items, error } =
  // createCrudStore(...)` — and its return type, `CrudStore`, is published under no name,
  // so neither the hook arm nor the shape arm below ever saw it. `error` was added to it
  // and frozen nowhere; this is where it is frozen.
  breaks.push(...returnBreaks(live, live.factories, baseline.factories, 'factory'));

  // MICA-185. The type arm above reads a name at the entry point and stops; this one reads
  // the shape behind it. `AppTile.fg` becoming `AppTile.glyph` moves no export, no type
  // name, no prop and no hook member — `AppTile` is still published, still an object — and
  // every add-on that wrote `tile: { bg, fg }` is now passing a field `defineApp` does not
  // read. `typecheck` catches that one today only because the shell reads `fg` itself,
  // which is a coincidence and not a gate: the seven fixtures named on `shapeMembers` are
  // consumed by nothing in-tree, and every published type is in that position relative to
  // code this repo cannot see.
  //
  // **Additions are silent, deliberately, and this is the explicit answer.** A new
  // optional field, a new required field, a new union member: none is reported here, and
  // none is reported by `undeclaredAdditions` either. That is the same answer the name arm
  // gave under MICA-180 and the prop and hook arms give — an add-on reading a type is not
  // broken by the type gaining a member, and a gate demanding a version bump for one is a
  // gate somebody switches off. Two things follow and are worth saying. A *required* field
  // added to an input type (`AppKeybindInput` gaining `when: string`) does break an add-on
  // at its next build; it does not break a bundle already published, which is the case
  // this file exists for, and the optionality increment is where that distinction would be
  // drawn. And a *widened* union (`AppUpdateKind` gaining `'older'`) breaks an exhaustive
  // `switch` at the add-on's next build and nothing at runtime — the same shape, the same
  // answer.
  //
  // Optionality is compared, in both directions (MICA-434). It used to be stripped, and
  // that hid a real break each way: a field going **required to optional** hands every
  // reader a `T | undefined` it never checked for — `Contact.citizenid` under MICA-433 —
  // and one going **optional to required** refuses every writer that left it out. A
  // published type is read by some add-ons and written by others, and this file cannot
  // tell which, so both are reported. Each such change is then recorded in the baseline
  // deliberately, with a comment saying why, as the MICA-433 lines below already are.
  for (const [name, members] of Object.entries(baseline.shapes ?? {})) {
    if (!(name in (live.shapes ?? {}))) {
      // Same shape as the props and hook arms: a type that is gone entirely is already a
      // `type export removed` line, but one still published whose shape came back
      // unreadable — an object turned into an index signature, a resolution that broke —
      // is a parse that went blind, and skipping it is the fail-open AGENTS.md names.
      const stillPublished = Object.values(live.types ?? {}).some((names) => names.includes(name));
      if (stillPublished) {
        breaks.push({ where: name, what: 'its shape', kind: 'shape could not be read' });
      }
      continue;
    }
    const now = optionality(live.shapes?.[name] ?? []);
    for (const [member, wasOptional] of optionality(members)) {
      const isOptional = now.get(member);
      if (isOptional === undefined) {
        breaks.push({
          where: name,
          what: wasOptional ? `${member}?` : member,
          kind: member.startsWith('|') ? 'type union member removed' : 'type field removed'
        });
      } else if (isOptional !== wasOptional) {
        breaks.push({
          where: name,
          what: member,
          kind: isOptional ? 'type field became optional' : 'type field became required'
        });
      }
    }
  }

  return breaks;
};

const describeBreak = (b: Break): string => `${b.where}: ${b.what} (${b.kind})`;

/** A name on the live surface that no baseline records a decision about. */
interface Addition {
  where: string;
  what: string;
  kind: 'export' | 'type export' | 'vocabulary member';
}

/**
 * The other direction, and the one this file used to leave alone (MICA-180).
 *
 * `breakingChanges` above walks the *baseline* and asks whether each frozen name is still
 * there, so it can only ever see a removal. The docblock at the top of this file said so
 * outright — "a surface can still *widen* by `git add` with nobody deciding it should be
 * public. That is a review question, not a build one." That was a defensible call when the
 * SDK was a directory in this tree. It stopped being one when the SDK became a package an
 * outside author compiles against, because a widening is a **promise**: the moment an
 * add-on imports a name, removing it is a break, and under the old behaviour nobody ever
 * decided to make the promise.
 *
 * The mechanism is not hypothetical. `scripts/generate-barrels.js` globs `sdk/host/*.ts`
 * into `host/index.ts`, and `index.ts` re-exports that whole barrel — so writing a file in
 * that directory publishes every export in it, at `git add` time, with nothing reacting.
 * MICA-179 walked into it one ticket after MICA-176 deliberately put `host/seam/` a
 * directory down to avoid exactly that glob. When the people who know about the trap fall
 * into it, the trap is the problem.
 *
 * So this walks the *live* surface instead and reports names the baselines do not mention.
 * The cost is a line per genuine addition, which is the price of having decided.
 *
 * `derived` is the deliberate exemption, kept to names whose publication is not a per-name
 * decision at all: `sdk/icons.ts` is generated and its entire contract is that every icon
 * is republished, so demanding a baseline edit per icon would be ceremony for a choice
 * nobody makes. It exempts additions only — an icon that *disappears* is still a removal,
 * and `breakingChanges` still sees it.
 *
 * Props are deliberately out of scope, and so are hook return members. A new prop or a new
 * member is a widening too, but an optional one breaks nobody and the arms above already
 * treat it that way; this exists for names entering the surface, which is what the barrel
 * glob does silently.
 *
 * Pure, like its neighbour, so the probes at the bottom can drive it with input this repo
 * does not have.
 */
const undeclaredAdditions = (
  live: Surface,
  baseline: Surface,
  derived: ReadonlySet<string>
): Addition[] => {
  const additions: Addition[] = [];

  for (const [entry, names] of Object.entries(live.exports)) {
    const frozen = new Set(baseline.exports[entry] ?? []);
    for (const name of names) {
      if (!frozen.has(name) && !derived.has(name)) {
        additions.push({ where: entry, what: name, kind: 'export' });
      }
    }
  }

  for (const [entry, names] of Object.entries(live.types ?? {})) {
    const frozen = new Set(baseline.types?.[entry] ?? []);
    for (const name of names) {
      if (!frozen.has(name) && !derived.has(name)) {
        additions.push({ where: entry, what: name, kind: 'type export' });
      }
    }
  }

  for (const [vocabulary, members] of Object.entries(live.vocabularies ?? {})) {
    const frozen = new Set(baseline.vocabularies?.[vocabulary] ?? []);
    for (const member of members) {
      if (!frozen.has(member)) {
        additions.push({ where: vocabulary, what: member, kind: 'vocabulary member' });
      }
    }
  }

  return additions;
};

const describeAddition = (a: Addition): string => `${a.where}: ${a.what} (${a.kind} added)`;

/** MICA-460. One published signature that is not the frozen one. */
interface SignatureChange {
  entry: string;
  name: string;
  kind:
    | 'signature changed'
    | 'signature not frozen'
    | 'signature could not be read'
    | 'no longer callable';
  was: string[];
  now: string[];
}

/**
 * MICA-460. Every difference between the published signatures and `BASELINE_SIGNATURES`.
 *
 * Unlike `breakingChanges` this reports **any** change, widenings included, and reports a
 * function the baseline has no row for: see `BASELINE_SIGNATURES` for why the comparison is
 * text and the baseline total. Scoped to the entry points the baseline names, which
 * `froze the signature of every published function` holds to the published ones.
 *
 * Pure, like its neighbours, so the probes at the bottom can drive it with input this repo
 * does not have.
 */
const signatureChanges = (
  live: Record<string, Record<string, string[] | null>>,
  baseline: Record<string, Record<string, string[]>>,
  exports: Record<string, string[]>
): SignatureChange[] => {
  const changes: SignatureChange[] = [];
  for (const [entry, frozenRows] of Object.entries(baseline)) {
    const frozen = new Map(Object.entries(frozenRows));
    const now = new Map(Object.entries(live[entry] ?? {}));
    const exported = new Set(exports[entry] ?? []);

    for (const [name, was] of frozen) {
      const current = now.get(name);
      // Gone from the entry point entirely: already an `export removed` line.
      if (!exported.has(name)) continue;
      if (current === undefined) {
        // Still exported and no longer callable: a function turned into a constant, say.
        // Every call an add-on wrote is now a type error.
        changes.push({ entry, name, kind: 'no longer callable', was, now: [] });
      } else if (current === null) {
        changes.push({ entry, name, kind: 'signature could not be read', was, now: [] });
      } else if (current.join('\n') !== was.join('\n')) {
        changes.push({ entry, name, kind: 'signature changed', was, now: current });
      }
    }

    for (const [name, current] of now) {
      if (frozen.has(name)) continue;
      changes.push(
        current === null
          ? { entry, name, kind: 'signature could not be read', was: [], now: [] }
          : { entry, name, kind: 'signature not frozen', was: [], now: current }
      );
    }
  }
  return changes;
};

/**
 * Where two printed signatures first part, with about forty characters either side. Several
 * frozen signatures run past two thousand characters, and a `was`/`now` pair that long cannot
 * be compared by eye.
 */
const firstDifference = (was: string, now: string): string => {
  let start = 0;
  while (start < was.length && start < now.length && was[start] === now[start]) start++;
  let end = 0;
  while (
    end < was.length - start &&
    end < now.length - start &&
    was[was.length - 1 - end] === now[now.length - 1 - end]
  ) {
    end++;
  }
  const excerpt = (text: string): string => {
    const from = Math.max(0, start - 40);
    const to = Math.min(text.length, text.length - end + 40);
    return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
  };
  return `at character ${start}: was «${excerpt(was)}» now «${excerpt(now)}»`;
};

const describeSignatureChange = (c: SignatureChange): string => {
  const head = `${c.entry} › ${c.name}: ${c.kind}`;
  if (c.kind === 'signature not frozen') {
    return [head, ...c.now.map((s) => `    now: ${s}`)].join('\n');
  }
  if (c.kind !== 'signature changed') {
    return [head, ...c.was.map((s) => `    was: ${s}`)].join('\n');
  }
  const lines = [head];
  const overloads = Math.max(c.was.length, c.now.length);
  if (c.was.length !== c.now.length) {
    lines.push(`  overloads: was ${c.was.length}, now ${c.now.length}`);
  }
  for (let i = 0; i < overloads; i++) {
    const was = c.was[i];
    const now = c.now[i];
    if (was === now) continue;
    lines.push(`  overload ${i + 1} of ${overloads}`);
    lines.push(`    was: ${was ?? '(none)'}`);
    lines.push(`    now: ${now ?? '(none)'}`);
    if (was !== undefined && now !== undefined) lines.push(`    ${firstDifference(was, now)}`);
  }
  return lines.join('\n');
};

// ---------------------------------------------------------------------------
// `index.ts` against `addon.ts`
// ---------------------------------------------------------------------------

/**
 * The second half of this gate, and the half that catches a defect this repo has today.
 *
 * `@mica/sdk` is **two files**. In-process it is `index.ts`; inside a `core: false`
 * add-on's own bundle `vite.addon.config.ts` rewrites the specifier to `addon.ts`. But
 * `tsconfig.app.json` maps it to `index.ts` for everybody, so an add-on that imports a
 * name present on `index.ts` and absent from `addon.ts` **typechecks clean and fails at
 * `vite build`** — and there is no alias for `@mica/sdk/core` in the add-on config at
 * all. `addon.ts`'s own docblock records that this has already bitten once: "Notes
 * reaching for `fade` is what found it."
 *
 * Nothing pinned the two together. `seam.test.ts` checks `addon.ts` for shell imports and
 * never compares its export list to `index.ts`'s.
 *
 * So: every difference between them must be **declared** below. The lists are not an
 * exemption mechanism — they are the record of which differences somebody chose, so that
 * a new one reddens the build instead of waiting for an add-on author to hit it.
 */

/** `export * from '...'` specifiers in a barrel. */
const starReexports = (file: string): string[] =>
  [...readFileSync(join(SDK_DIR, file), 'utf8').matchAll(/^export \* from '([^']+)'/gm)]
    .map((m) => m[1])
    .sort();

/**
 * Named re-exports in a barrel, types included and marked.
 *
 * Static, unlike `exportNames` above, and that is the point: `export type { Host }` has no
 * runtime footprint, so a type that crosses one barrel and not the other is invisible to
 * an import. Both barrels write their type re-exports as literal `export type { ... } from`
 * lines, which is exactly what this reads.
 */
const namedReexports = (file: string): string[] => {
  const source = readFileSync(join(SDK_DIR, file), 'utf8');
  const names: string[] = [];
  for (const m of source.matchAll(/^export\s+(type\s+)?\{([^}]*)\}\s*from\s*'[^']+'/gm)) {
    const blockIsType = Boolean(m[1]);
    for (const raw of m[2].split(',')) {
      const part = raw.trim();
      if (part.length === 0) continue;
      const isType = blockIsType || part.startsWith('type ');
      const bare = part.startsWith('type ') ? part.slice(5).trim() : part;
      const name = (bare.split(' as ').pop() ?? bare).trim();
      names.push(isType ? `type ${name}` : name);
    }
  }
  return [...new Set(names)].sort();
};

/**
 * On `index.ts`, deliberately not on `addon.ts`: the shell's reads of its own add-on
 * configuration — the trusted hosts, the Store catalog URL and the catalog itself — which
 * the Store app renders and a sandboxed add-on has no use for.
 *
 * The two **setters** beside them are deliberately absent from both barrels, not listed
 * here: a sandboxed add-on able to name its own host as trusted is the hole the sandbox
 * exists to close, and an in-process app able to do the same is that hole one step
 * further in. The shell imports them by path. `NEVER_EXPORTED` holds them off.
 */
const SHELL_ONLY_BY_DESIGN = [
  'fetchCatalog',
  'getRemoteCatalogUrl',
  'getTrustedRemoteAppHosts',
  'type CatalogEntry'
];

/**
 * Names no entry point may export, as a value or a type. The two setters configure the
 * shell's add-on trust boundary — which hosts a bundle may be fetched from, and which
 * catalog the Store and the update check read — and that is the operator's decision,
 * made once at boot by `web/src/shell/state/remoteAppConfig.ts`. Both were on `index.ts`
 * until it was noticed that any in-process app could rewrite them.
 *
 * Written down because the gates above would not hold the line alone: putting one back
 * fails `publishes nothing nobody decided to publish`, whose own message says to add the
 * name to the baseline — which is the right answer for an ordinary export and the wrong
 * one here.
 *
 * `forgetCharacterStores` (MICA-384) empties every in-process list store on a character
 * load. An app able to call it could blank every other app's list at will; the shell
 * imports it by path from `characterStores.ts`.
 *
 * `hydrateSettings`, `registerPersistedReset` and `registerPersistedRehydrate` (2026-10-19)
 * are the shell's settings plumbing: re-read every saved setting, or register a callback the
 * shell runs on every live persisted store when an app is cleared or a character loads. They
 * were on both barrels with no permission behind them, through a re-export in `useStorage.ts`.
 * The shell imports them by path from `host/seam/`.
 */
const NEVER_EXPORTED = [
  'forgetCharacterStores',
  'hydrateSettings',
  'registerPersistedRehydrate',
  'registerPersistedReset',
  'setRemoteCatalogUrl',
  'setTrustedRemoteAppHosts'
];

/** On `addon.ts` only: the iframe entry point, which has no meaning in-process. */
const ADD_ON_ONLY_BY_DESIGN = ['bootAddOn'];

/**
 * Named on `addon.ts` and reaching `index.ts` only through its `export *`: the ten hooks
 * `addon.ts` re-types for an add-on (since 2026-10-19). Same names and the same functions on
 * both barrels; what differs is what they return, which `ADD_ON_HOOK_OMISSIONS` freezes.
 */
const RETYPED_FOR_ADD_ONS = Object.keys(ADD_ON_HOOK_OMISSIONS);

/**
 * Divergences nobody chose. **This list is a defect, not a policy** — it is written down
 * so it cannot grow in silence, and every entry is something an add-on should be able to
 * name and cannot.
 *
 * Closed by MICA-129: `placeholderAvatar` / `placeholderPhoto` / `placeholderPhotos`
 * (state-free and I/O-free, `lib/placeholderImage.ts` — `index.ts` said as much above its
 * own re-export of them) and the nineteen pure types whose **values already crossed** —
 * `createCrudStore`, `usePagedList`, `useKeybinds` and the rest were callable through
 * `addon.ts` with nothing to name what they returned — are now re-exported from `addon.ts`
 * too. Empty until the next divergence nobody meant to introduce.
 */
const KNOWN_DRIFT: string[] = [];

/** Names in `a` and not in `b`, minus the ones declared as intended. */
const undeclaredDivergence = (a: string[], b: string[], declared: string[]): string[] => {
  const other = new Set(b);
  const allowed = new Set(declared);
  return a.filter((name) => !other.has(name) && !allowed.has(name));
};

// ---------------------------------------------------------------------------
// The declared entry points: `sdk/package.json`'s `exports` map
// ---------------------------------------------------------------------------

/**
 * Everything above reads the entry points **as files**. `import * as sdkApp from './app'`
 * and `ts.createProgram` on `app.ts` both prove what that file publishes — and neither
 * proves that `@mica/sdk/app` still *names* it.
 *
 * That gap is not theoretical here, because **nothing in this tree resolves `@mica/sdk`
 * through the `exports` map at all**. `web/vite.config.ts` aliases the bare specifier and
 * both subpaths to absolute paths; `web/vite.addon.config.ts` does the same and points the
 * bare one at `addon.ts`; `web/tsconfig.app.json` path-maps all three. Even `main.ts`
 * imports the stylesheets by relative path, with a comment explaining that the alias would
 * shadow the specifier. Every one of those short-circuits package resolution before it
 * begins, so the map is read by exactly one kind of consumer: one outside this repo.
 * Rename `./app` to `./manifest`, drop `./core`, or point `.` at some other file, and
 * `typecheck`, `test:unit`, `test:e2e` and `build` are all green while every published
 * add-on fails to resolve the SDK at all. That is the shape of the ReactionBar incident at
 * the top of this file — in-tree call sites all updated, out-of-tree ones all broken — one
 * layer further out, at the specifier rather than at the name behind it.
 *
 * So this section asserts the two halves agree: every entry point whose surface is frozen
 * above is published under the subpath an add-on writes, and it resolves to the very file
 * that surface was read from.
 *
 * **Two things it deliberately does not do.**
 *
 * First, it does not decide what `.` means; it holds the map to the decision already made.
 * MICA-125 settled it: `.` is `addon.ts`, the barrel a `core: false` bundle compiles
 * against, because the audience that reads the map rather than an alias is outside this
 * repo. `index.ts` is the shell's barrel and is published under no subpath; the shell
 * reaches it through `web/vite.config.ts`'s alias. `SUBPATH_OF_ENTRY` and
 * `UNPUBLISHED_BY_DESIGN` below are that decision written down, and `sdk/package.json`'s
 * `//exports` says why. The gate fires if the map disagrees with them in either
 * direction, so changing the answer means changing those two lists in the same diff.
 *
 * Second, **the stylesheets are out of contract** and stay that way. `sdk/version.ts` says
 * at length why `SDK_CONTRACT_VERSION` must not move for a colour tweak: an add-on's CSS is
 * inlined from whatever `vite.addon.config.ts` injected at *its* build, so no add-on can
 * have compiled against one stylesheet and been handed another. The `.css` subpaths are
 * therefore checked for one thing only — that the file they name is on disk — which no edit
 * to a stylesheet's *contents* can ever fail. They reach no baseline, no version pin, and
 * no assertion about names.
 */

/** The `exports` map exactly as `sdk/package.json` declares it. */
const packageExports = (): Record<string, unknown> => {
  const pkg = JSON.parse(readFileSync(join(SDK_DIR, 'package.json'), 'utf8')) as {
    exports?: Record<string, unknown>;
  };
  return pkg.exports ?? {};
};

/**
 * The subpath each frozen entry point is published under — the string an add-on author
 * actually types. `ENTRY_FILES` says what each one has to resolve to.
 */
const SUBPATH_OF_ENTRY: Record<string, string> = {
  '@mica/sdk (add-on bundle)': '.',
  '@mica/sdk/app': './app',
  '@mica/sdk/core': './core',
  '@mica/sdk/dev': './dev'
};

/**
 * Frozen above, published by nobody — see the second-to-last paragraph of the docblock.
 *
 * `index.ts` is the **shell's** barrel, and MICA-125 made `.` resolve to `addon.ts`
 * instead. The bare specifier is target-dependent by nature: in this repo the shell build
 * and the add-on build alias `@mica/sdk` to different files, so the map can be right for
 * exactly one audience, and the audience that reads a map rather than an alias is the one
 * outside this repo. That is add-on authors.
 *
 * So the shell reaches its own barrel through `web/vite.config.ts`, the way `addon.ts` used
 * to be reached, and an outside consumer resolving `@mica/sdk` now gets the barrel it can
 * actually use. Publishing `index.ts` under some subpath of its own was considered and
 * rejected: it exports four shell-only names backed by shell state and no `bootAddOn`, so a
 * subpath for it would be a supported way to reach something unusable.
 */
const UNPUBLISHED_BY_DESIGN = ['@mica/sdk'];

/** Subpaths publishing the design system rather than a module. Out of contract (above). */
const isStylesheet = (subpath: string): boolean => subpath.endsWith('.css');

/**
 * MICA-312. Subpaths publishing build tooling, each pinned to the file it names.
 *
 * Out of contract on the stylesheets' reasoning, one step further: an author's tooling
 * imports these and no bundle ever does, so no installed add-on can have compiled against
 * one and run against another, and `SDK_CONTRACT_VERSION` does not move for them. But
 * unlike a stylesheet, the *path* is what an author's own config writes —
 * `import cefFloor from '@mica/sdk/stylelint'` — so a rename or a retarget fails here rather
 * than at their desk. What the config says is not frozen: that is the floor, and the floor
 * tightening is the point of it.
 */
const TOOLING_SUBPATHS: Record<string, string> = {
  './stylelint': './checks/stylelint.config.js'
};

/**
 * Every way the map and the frozen surface can disagree, as one list of readable lines.
 *
 * Pure, and takes its declarations as arguments, so the block at the bottom of this file
 * can drive it with a broken map and watch it fire — the same treatment `breakingChanges`
 * gets, for the same reason.
 */
const exportsMapProblems = (
  map: Record<string, unknown>,
  subpathOf: Record<string, string>,
  files: Record<string, string>,
  unpublished: string[],
  tooling: Record<string, string> = {}
): string[] => {
  const problems: string[] = [];

  for (const [subpath, expected] of Object.entries(tooling)) {
    if (!(subpath in map)) {
      problems.push(
        `${subpath}: not in the exports map, so \`@mica/sdk${subpath.slice(1)}\` no longer ` +
          "resolves for the author's tooling that imports it"
      );
    } else if (map[subpath] !== expected) {
      problems.push(
        `${subpath}: names ${JSON.stringify(map[subpath])}, but the tooling it publishes is ` +
          `${expected}`
      );
    }
  }
  const published = new Set(Object.values(subpathOf));
  const unpublishedFiles = new Map(unpublished.map((entry) => [`./${files[entry]}`, entry]));

  for (const [entry, subpath] of Object.entries(subpathOf)) {
    const expected = `./${files[entry]}`;
    if (!(subpath in map)) {
      problems.push(`${subpath}: not in the exports map, so \`${entry}\` no longer resolves`);
      continue;
    }
    const target = map[subpath];
    // A conditional entry (`{ svelte: …, default: … }`) is a shape nobody has needed here
    // yet. Reading one wrong would be worse than refusing it, so this refuses it: a gate
    // that shrugs at input it cannot parse is a gate that passes.
    if (typeof target !== 'string') {
      problems.push(
        `${subpath}: declared as ${JSON.stringify(target)}, not a path — teach this gate the ` +
          'shape rather than leaving the entry unchecked'
      );
      continue;
    }
    if (target !== expected) {
      problems.push(`${subpath}: names ${target}, but ${entry}'s frozen surface is ${expected}`);
    }
  }

  for (const [subpath, target] of Object.entries(map)) {
    if (published.has(subpath) || isStylesheet(subpath) || subpath in tooling) continue;
    const entry = typeof target === 'string' ? unpublishedFiles.get(target) : undefined;
    problems.push(
      entry === undefined
        ? `${subpath}: an entry point no frozen surface covers — add it to ENTRY_POINTS and ` +
            'freeze what it publishes, or take it back out of the map'
        : `${subpath}: publishes ${String(target)}, which UNPUBLISHED_BY_DESIGN says this ` +
            `package does not publish. If that decision has been made, move ${entry} into ` +
            'SUBPATH_OF_ENTRY and say so in the CHANGELOG'
    );
  }

  return problems;
};

// ---------------------------------------------------------------------------

describe('the SDK public surface (MICA-125)', () => {
  const exportsNow = liveExports();
  const propsNow = liveProps();
  // Read off `@mica/sdk`, which is the superset: every vocabulary an add-on can see is
  // re-exported there too, and the parity block below is what keeps that true.
  const vocabulariesNow = vocabularies(sdkIndex);
  // One `ts.createProgram` for the whole file. Every assertion below reads this.
  const typedNow = typecheckerExports();
  const typesNow = Object.fromEntries(
    Object.entries(typedNow).map(([id, entry]) => [id, entry.types])
  );
  // Read off `@mica/sdk` alone, and not off every entry point merged. See
  // `freezes what every published hook returns` below for why that is the whole scope.
  const hooksNow = typedNow['@mica/sdk'].hooks;
  // MICA-400. The same scope as `hooksNow`; `addon.ts` is held to the same baseline in
  // `breaks no add-on through the factories its own barrel types`.
  const factoriesNow = typedNow['@mica/sdk'].factories;
  // MICA-185. Scoped to `@mica/sdk` on the same terms as `hooksNow`; see `reads the shape
  // of every published type` for the assertion that this still covers `addon.ts`.
  //
  // MICA-398: `@mica/sdk/dev` publishes types `index.ts` does not — `MountedAddon`,
  // `MountAddonOptions` and the mock's two — and an add-on's own tests name them, so their
  // shapes are frozen too. Merged into one map rather than given a second arm, because a
  // field dropped from either is the same break; `reads the shape of every published type`
  // holds the two sources apart by name.
  const shapesNow = { ...typedNow['@mica/sdk/dev'].shapes, ...typedNow['@mica/sdk'].shapes };
  // MICA-460. Every published entry point, not `index.ts`: see `BASELINE_SIGNATURES`.
  const signaturesNow = Object.fromEntries(
    Object.keys(SUBPATH_OF_ENTRY).map((entry) => [entry, typedNow[entry].signatures])
  );

  describe('the gate can actually run', () => {
    // Every assertion below compares two lists. If either side comes back empty — a
    // failed import, a barrel that moved, a parser that lost sight of the destructure —
    // the comparison passes over nothing and reads as a clean bill of health. AGENTS.md
    // is explicit that a check which cannot run reads as a pass, so each input is
    // asserted to be there before anything is compared against it.

    it('imported every entry point', () => {
      expect(Object.keys(exportsNow).sort()).toEqual(Object.keys(ENTRY_POINTS).sort());
      for (const [entry, names] of Object.entries(exportsNow)) {
        expect(names.length, `${entry} exported nothing — the import failed`).toBeGreaterThan(0);
      }
    });

    it('found a surface of the size this SDK actually has', () => {
      // Floors, not exact counts: additions are allowed (see the header), so an equality
      // here would fire on every new icon. These are far enough below today's numbers to
      // be quiet, and far enough above zero that a half-resolved barrel is loud.
      expect(exportsNow['@mica/sdk'].length).toBeGreaterThanOrEqual(150);
      expect(exportsNow['@mica/sdk (add-on bundle)'].length).toBeGreaterThanOrEqual(150);
      expect(exportsNow['@mica/sdk/app'].length).toBeGreaterThanOrEqual(2);
      expect(exportsNow['@mica/sdk/core'].length).toBeGreaterThanOrEqual(3);
      expect(Object.keys(propsNow).length).toBeGreaterThanOrEqual(70);
      // `ALL_PERMISSIONS` at minimum. A zero here means the module resolved to something
      // that is not the SDK, and the vocabulary arm below would compare against nothing.
      expect(Object.keys(vocabulariesNow).length).toBeGreaterThan(0);
      expect(vocabulariesNow.ALL_PERMISSIONS?.length ?? 0).toBeGreaterThanOrEqual(25);
    });

    it('asked the typechecker about every entry point', () => {
      expect(
        Object.keys(ENTRY_FILES).sort(),
        'ENTRY_FILES and ENTRY_POINTS name different entry points, so one arm of this gate ' +
          'is checking something the other is not'
      ).toEqual(Object.keys(ENTRY_POINTS).sort());
      expect(Object.keys(typedNow).sort()).toEqual(Object.keys(ENTRY_POINTS).sort());

      // Floors, like the runtime ones above and for a sharper reason: if `sdk/env.d.ts`
      // stopped reaching `declare module '*.svelte'`, every component export would resolve
      // to nothing and land in `types` instead of `values`. The counts, not an exception,
      // are what make that visible.
      expect(typedNow['@mica/sdk'].values.length).toBeGreaterThanOrEqual(150);
      expect(typedNow['@mica/sdk (add-on bundle)'].values.length).toBeGreaterThanOrEqual(150);
      expect(
        typedNow['@mica/sdk'].types.length,
        'no type-only exports resolved out of index.ts — the program did not build the ' +
          'surface this arm exists to check'
      ).toBeGreaterThanOrEqual(60);
      expect(typedNow['@mica/sdk (add-on bundle)'].types.length).toBeGreaterThanOrEqual(59);
    });

    it('classifies value against type the way the module loader does', () => {
      // The load-bearing cross-check, and the reason the runtime arm is kept rather than
      // replaced. Two independent readings of the same modules — one by importing
      // them, one by resolving them — must agree exactly on which names survive
      // compilation. If they ever disagree, the classifier is wrong and the type list it
      // produced is not trustworthy, so this fails rather than under-reporting in silence.
      for (const entry of Object.keys(ENTRY_POINTS)) {
        expect(
          typedNow[entry].values,
          `${entry}: the typechecker and an \`import *\` disagree about which exports have a ` +
            'runtime value, so the type-only list below is derived from a bad split'
        ).toEqual(exportsNow[entry]);
      }
    });

    it('read the props of every exported component', () => {
      // `null` means the file declares `$props` and this file's parser could not find it —
      // a new destructuring style, say. Reporting that as "no props" would silently retire
      // the half of this gate that exists because of ReactionBar.
      const unreadable = Object.entries(propsNow)
        .filter(([, props]) => props === null)
        .map(([name]) => name);

      expect(
        unreadable,
        'the props parser could not read these components, so their shape is unchecked'
      ).toEqual([]);

      // And a component with no props at all is suspicious enough to name: every one in
      // this tree takes at least a `class`.
      const empty = Object.entries(propsNow)
        .filter(([, props]) => props !== null && props.length === 0)
        .map(([name]) => name);
      expect(empty, 'no props parsed — the destructure was found but read as empty').toEqual([]);
    });

    it('every exported component is reachable from an entry point', () => {
      // The component list is parsed out of the barrel source; the export lists come from
      // the real modules. Cross-checking them is what keeps the parse honest — a barrel
      // rewritten in a style the regex does not match would otherwise shrink the component
      // list to nothing without a word.
      const reachable = new Set(Object.values(exportsNow).flat());
      const orphans = Object.keys(propsNow).filter((name) => !reachable.has(name));

      expect(orphans, 'parsed out of a barrel but exported by no entry point').toEqual([]);
    });

    it('has a baseline to compare against', () => {
      // Emptied, truncated or half-deleted, the lists below would report every export as
      // unchanged and pass.
      expect(
        Object.keys(BASELINE_EXPORTS).sort(),
        'the frozen export baseline is missing an entry point — restore it rather than ' +
          'letting the gate go quiet'
      ).toEqual(Object.keys(ENTRY_POINTS).sort());
      expect(BASELINE_EXPORTS['@mica/sdk'].length).toBeGreaterThanOrEqual(150);
      expect(BASELINE_EXPORTS['@mica/sdk (add-on bundle)'].length).toBeGreaterThanOrEqual(150);
      expect(Object.keys(BASELINE_PROPS).length).toBeGreaterThanOrEqual(70);
      expect(Object.values(BASELINE_PROPS).flat().length).toBeGreaterThanOrEqual(100);
      expect(
        Object.keys(BASELINE_VOCABULARIES).length,
        'the frozen vocabulary baseline is missing — restore it rather than letting the ' +
          'gate go quiet'
      ).toBeGreaterThan(0);
      expect(BASELINE_VOCABULARIES.ALL_PERMISSIONS.length).toBeGreaterThanOrEqual(25);
      expect(
        Object.keys(BASELINE_TYPE_EXPORTS).sort(),
        'the frozen type-only baseline is missing an entry point — restore it rather than ' +
          'letting the gate go quiet'
      ).toEqual(Object.keys(ENTRY_POINTS).sort());
      expect(BASELINE_TYPE_EXPORTS['@mica/sdk'].length).toBeGreaterThanOrEqual(60);
      expect(BASELINE_TYPE_EXPORTS['@mica/sdk (add-on bundle)'].length).toBeGreaterThanOrEqual(59);
      // MICA-188. The hook arm is the one that goes quiet most cheaply: if the checker
      // stopped resolving call signatures — an ambient declaration lost, a hook re-exported
      // through something the program cannot see — `returnMembers` returns `null` for every
      // hook, `hooksNow` comes back `{}`, and `breakingChanges` would then report every
      // frozen hook as `shape could not be read` rather than silently. These floors make the
      // *baseline* side just as loud, and catch a half-deleted list.
      expect(
        Object.keys(BASELINE_HOOK_RETURNS).length,
        'the frozen hook-return baseline is missing — restore it rather than letting the ' +
          'gate go quiet'
      ).toBeGreaterThanOrEqual(45);
      expect(Object.values(BASELINE_HOOK_RETURNS).flat().length).toBeGreaterThanOrEqual(250);
      expect(Object.keys(hooksNow).length).toBeGreaterThanOrEqual(45);
      expect(Object.values(hooksNow).flat().length).toBeGreaterThanOrEqual(250);
      // MICA-400. The factory arm goes quiet the same way, and is small enough that a floor
      // is the whole list: every frozen factory must still be read off the live checker.
      expect(
        Object.keys(BASELINE_FACTORY_RETURNS).length,
        'the frozen factory-return baseline is missing — restore it rather than letting the ' +
          'gate go quiet'
      ).toBeGreaterThanOrEqual(3);
      expect(Object.keys(factoriesNow).sort()).toEqual(
        expect.arrayContaining(Object.keys(BASELINE_FACTORY_RETURNS))
      );
      // MICA-185. Same reasoning for the shape arm: if `getDeclaredTypeOfSymbol` stopped
      // resolving, `shapesNow` would come back `{}` and every frozen type would be reported
      // as unreadable — loud. These floors keep the *baseline* side as loud, so a
      // half-deleted list cannot pass by checking nothing. 68 types and 451 members today.
      expect(
        Object.keys(BASELINE_TYPE_SHAPES).length,
        'the frozen type-shape baseline is missing — restore it rather than letting the ' +
          'gate go quiet'
      ).toBeGreaterThanOrEqual(60);
      expect(Object.values(BASELINE_TYPE_SHAPES).flat().length).toBeGreaterThanOrEqual(400);
      expect(Object.keys(shapesNow).length).toBeGreaterThanOrEqual(60);
      expect(Object.values(shapesNow).flat().length).toBeGreaterThanOrEqual(400);
    });

    it('froze the signature of every published function', () => {
      // MICA-460. Scope first: the baseline names exactly the published entry points, so a
      // subpath added to the map without a row here is loud rather than unchecked.
      expect(
        Object.keys(BASELINE_SIGNATURES).sort(),
        'BASELINE_SIGNATURES and SUBPATH_OF_ENTRY name different entry points, so a published ' +
          'one has signatures nobody froze, or an unpublished one is being held to them'
      ).toEqual(Object.keys(SUBPATH_OF_ENTRY).sort());

      // Floors on both sides, for the reason every other arm has them: a reader that went
      // blind returns `{}`, and the differ would then report every row as not callable —
      // loud — but a half-deleted baseline would check nothing. 104, 2, 8 and 2 today.
      const floors: Record<string, number> = {
        '@mica/sdk (add-on bundle)': 100,
        '@mica/sdk/app': 2,
        '@mica/sdk/core': 8,
        '@mica/sdk/dev': 2
      };
      for (const [entry, floor] of Object.entries(floors)) {
        expect(
          Object.keys(BASELINE_SIGNATURES[entry] ?? {}).length,
          `${entry}: the frozen signature baseline is missing rows — restore it rather than ` +
            'letting the gate go quiet'
        ).toBeGreaterThanOrEqual(floor);
        expect(Object.keys(signaturesNow[entry] ?? {}).length).toBeGreaterThanOrEqual(floor);
      }

      // The component exclusion cannot fail open: what the reader set aside as components
      // is exactly the barrel parse's components on that entry point, no more and no fewer.
      for (const entry of Object.keys(SUBPATH_OF_ENTRY)) {
        const parsed = exportsNow[entry].filter((name) => name in propsNow).sort();
        expect(
          typedNow[entry].components,
          `${entry}: the signature arm set aside as components a different list from the ` +
            'barrels, so a function is going unfrozen or a component is being printed'
        ).toEqual(parsed);
      }

      // And the reader reads the real program: two literals, one overloaded.
      expect(signaturesNow['@mica/sdk/app'].defineApp).toEqual([
        '(manifest: AppManifestInput) => AppManifest'
      ]);
      expect(signaturesNow['@mica/sdk (add-on bundle)'].useService).toEqual([
        '<const D extends AddonServiceDeclaration>(declaration: D) => DeclaredService<D>',
        '(serviceId: string) => { id: string; call: <T = unknown>(action: string, data?: ' +
          'unknown, defaultValue?: T | undefined) => Promise<T>; }'
      ]);
    });

    it("prints signatures with the compiler an add-on's check runs", () => {
      // MICA-460, repointed by MICA-486. `BASELINE_SIGNATURES` is the published contract as
      // an add-on author's checker reads it, and it is text a compiler printed, so it means
      // that only while the printer is the compiler the author runs. An add-on's `pnpm check`
      // is `svelte-check` on the add-on template's own `typescript` pin, with no `--tsgo` —
      // so that pin, not `sdk/`'s, is the one to hold. `sdk/`'s `typescript` is still 6, but
      // only because `typescript-eslint` loads it; this package's own `svelte-check` reads
      // its types with 7.1 through `@typescript/native` and `--tsgo` (MICA-515), so its 6
      // prints nothing anyone reads.
      const template = JSON.parse(
        readFileSync(join(SDK_DIR, '..', 'tools', 'addon-template', 'package.json'), 'utf8')
      ) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
      const pin = template.devDependencies?.typescript;
      const recapture =
        'When the compiler moves, re-capture BASELINE_SIGNATURES in its own commit and ' +
        'confirm the diff is printing only — the same functions, the same parameters and ' +
        'returns, spelled differently — before anything else lands on top';
      // A caret or a range lets an author install a minor the printer is not, so the pin has
      // to name one minor for the comparison below to mean anything.
      const pinned = /^~?(\d+\.\d+)\.\d+$/.exec(pin ?? '');
      expect(
        pinned,
        `tools/addon-template/package.json pins typescript as ${String(pin)}. It must name ` +
          'one minor (`~X.Y.Z` or `X.Y.Z`): BASELINE_SIGNATURES is printed by one compiler, ' +
          'and a floating pin lets an add-on check with another'
      ).not.toBeNull();
      // The premise this test rests on: an add-on's checker is that pin, not a native
      // compiler beside it. The flag is how this test's last premise went false unnoticed.
      expect(
        template.scripts?.check ?? '',
        "the add-on template's `check` script runs svelte-check through a native compiler, " +
          'so its `typescript` pin is no longer what reads an add-on. Repoint this test at ' +
          'whatever is'
      ).not.toContain('--tsgo');
      const minor = (version: string): string => version.split('.').slice(0, 2).join('.');
      expect(
        minor(ts.version),
        `typescript-ast-parser is ${ts.version} and the add-on template pins typescript ` +
          `${String(pin)}. BASELINE_SIGNATURES was printed by the first and must read the way ` +
          `the second checks an add-on. ${recapture}`
      ).toBe(pinned?.[1]);
    });
  });

  it('has a baseline frozen at the version it is pinned to', () => {
    // The two move together or not at all. Bumping the pin without re-freezing would
    // leave a stale list that agrees with nothing, and re-freezing without bumping the pin
    // would let a break through as a quiet edit. Neither is a lane's to do: the pin moves
    // only on the owner's explicit go-ahead (MICA-459, `version.test.ts`), and the
    // re-freeze is part of the owner's own bump, not a way to finish one.
    expect(
      BASELINE_VERSION,
      `the baseline was frozen at v${BASELINE_VERSION} but the contract is pinned to ` +
        `v${SDK_CONTRACT_VERSION}. SDK_CONTRACT_VERSION moves only on the owner's explicit ` +
        'go-ahead — see sdk/version.test.ts; if a change seems to call for moving it, ' +
        'restore sdk/version.ts and return it to the lead as a finding. Re-capturing ' +
        'BASELINE_EXPORTS and BASELINE_PROPS at the new version is what the owner’s own ' +
        'bump also does, in the same commit; it is not a step a lane takes on its own'
    ).toBe(SDK_CONTRACT_VERSION);
  });

  it('breaks no add-on that was written against the pinned contract', () => {
    const props = Object.fromEntries(
      Object.entries(propsNow).map(([name, list]) => [name, list ?? []])
    );
    const found = breakingChanges(
      {
        exports: exportsNow,
        props,
        vocabularies: vocabulariesNow,
        types: typesNow,
        hooks: hooksNow,
        factories: factoriesNow,
        shapes: shapesNow
      },
      {
        exports: BASELINE_EXPORTS,
        props: BASELINE_PROPS,
        vocabularies: BASELINE_VOCABULARIES,
        types: BASELINE_TYPE_EXPORTS,
        hooks: BASELINE_HOOK_RETURNS,
        factories: BASELINE_FACTORY_RETURNS,
        shapes: BASELINE_TYPE_SHAPES
      }
    ).map(describeBreak);

    expect(
      found,
      `this changes the shape of \`@mica/sdk\` under every published \`core: false\` ` +
        `add-on, which compiled against v${SDK_CONTRACT_VERSION} and cannot be recompiled ` +
        'by you. A removal like this is a contract break, and the contract version moves ' +
        'only on the owner’s explicit go-ahead (owner rule, 2026-11-09) — see ' +
        'sdk/version.test.ts. Restore the source and return it to the lead as a finding; ' +
        'do not edit the baselines, SDK_CONTRACT_VERSION or sdk/version.ts to match. The ' +
        'owner’s own bump re-captures the baselines and writes the CHANGELOG entry under ' +
        '"Action required" in the same commit; it is not a step a lane takes. That applies to a ' +
        '`type export removed` line exactly as it does to a value: an add-on that writes ' +
        '`import type { Note }` is as broken by the name going away as one that calls a ' +
        'deleted hook — and so is a `type field removed` or `type union member removed` ' +
        'line: the name is still there and the add-on that wrote the old field is not ' +
        'compiled against it. `typecheck` being green is not evidence either way; it says ' +
        'the shell still compiles, not that a published bundle does. Adding an export, an ' +
        'optional prop, a field or a union member needs none of that and does not reach here.'
    ).toEqual([]);
  });

  /**
   * MICA-400. The factory arm above reads `index.ts`; `addon.ts` exports the same three
   * factories and types them alike today, but nothing makes it, so the add-on barrel is held
   * to the same frozen returns on its own rather than by assumption.
   */
  it('breaks no add-on through the factories its own barrel types', () => {
    const entry = '@mica/sdk (add-on bundle)';
    const published = new Set(exportsNow[entry]);
    const baseline = Object.fromEntries(
      Object.entries(BASELINE_FACTORY_RETURNS).filter(([name]) => published.has(name))
    );

    expect(Object.keys(baseline).length).toBeGreaterThan(0);
    expect(
      breakingChanges(
        {
          exports: { [entry]: exportsNow[entry] },
          props: {},
          factories: typedNow[entry].factories
        },
        { exports: {}, props: {}, factories: baseline }
      ).map(describeBreak),
      'an add-on destructures what these factories return, and `addon.ts` no longer types ' +
        'it. That is a contract break; restore the source and return it to the lead as a ' +
        'finding rather than editing BASELINE_FACTORY_RETURNS or SDK_CONTRACT_VERSION.'
    ).toEqual([]);
  });

  /**
   * The arm above reads hooks off `index.ts`, which a core app builds against; `addon.ts`
   * now types thirteen of them narrower, so what an add-on compiled against is read off the add-on
   * barrel here. Its baseline is `BASELINE_HOOK_RETURNS` minus
   * `ADD_ON_HOOK_OMISSIONS`, and the second half holds the omissions to the live checker, so
   * the add-on surface is exactly the frozen one minus the list and cannot drift in silence.
   */
  it('breaks no add-on through the hooks its own barrel types', () => {
    const entry = '@mica/sdk (add-on bundle)';
    const addOnHooks = typedNow[entry].hooks;
    const published = new Set(exportsNow[entry]);
    const strip = (member: string) => member.replace(/\?$/, '');

    const baseline: Record<string, string[]> = {};
    for (const [hook, members] of Object.entries(BASELINE_HOOK_RETURNS)) {
      if (!published.has(hook)) continue;
      const omitted = new Set(ADD_ON_HOOK_OMISSIONS[hook] ?? []);
      const kept = members.filter((member) => !omitted.has(strip(member)));
      // A hook that keeps nothing has no return shape to read; the drift check below is
      // what holds it to returning nothing at all.
      if (kept.length > 0) baseline[hook] = kept;
    }
    const found = breakingChanges(
      { exports: { [entry]: exportsNow[entry] }, props: {}, hooks: addOnHooks },
      { exports: {}, props: {}, hooks: baseline }
    ).map(describeBreak);
    expect(
      found,
      'an add-on compiled against these hook members and `addon.ts` no longer types them. ' +
        'That is a contract break, and the contract version moves only on the owner’s ' +
        'explicit go-ahead (owner rule, 2026-11-09) — see sdk/version.test.ts. Restore the ' +
        'source and return it to the lead as a finding; do not add the member to ' +
        'ADD_ON_HOOK_OMISSIONS or edit SDK_CONTRACT_VERSION to match. The owner’s own bump ' +
        'adds it there and writes the CHANGELOG entry in the same commit.'
    ).toEqual([]);

    const drift: string[] = [];
    for (const hook of Object.keys(hooksNow)) {
      if (!published.has(hook)) continue;
      const omitted = ADD_ON_HOOK_OMISSIONS[hook] ?? [];
      const expected = hooksNow[hook].filter((member) => !omitted.includes(strip(member)));
      const actual = addOnHooks[hook] ?? [];
      if (expected.join() !== actual.join()) {
        drift.push(
          `${hook}: add-on barrel returns [${actual.join(', ')}], expected [${expected.join(', ')}]`
        );
      }
      for (const member of omitted) {
        if (!hooksNow[hook].map(strip).includes(member)) {
          drift.push(`${hook}.${member}: omitted, but index.ts does not return it either`);
        }
      }
    }
    for (const hook of RETYPED_FOR_ADD_ONS) {
      if (!published.has(hook)) drift.push(`${hook}: retyped, but addon.ts does not export it`);
    }
    expect(
      drift,
      'ADD_ON_HOOK_OMISSIONS no longer describes the difference between the two barrels'
    ).toEqual([]);
  });

  /**
   * MICA-460. Every published function and hook still has exactly the signature an add-on
   * compiled against. The arms above see names; this sees what is passed and what comes back.
   */
  it('changes the signature of no published function or hook', () => {
    const found = signatureChanges(signaturesNow, BASELINE_SIGNATURES, exportsNow).map(
      describeSignatureChange
    );
    expect(
      found,
      'a published function or hook does not have the signature frozen in ' +
        'BASELINE_SIGNATURES, so an add-on compiled against the old one may not compile ' +
        'against this, and nothing in this repo builds one to find out. Read the was/now ' +
        'lines, then decide which this is before touching the baseline. ' +
        'WIDENING — every call that compiled before still compiles, and every use of what ' +
        'comes back still type-checks: a parameter accepts more than it did, a required ' +
        'parameter became optional, an optional parameter was appended, an overload was ' +
        'appended after the existing ones, the return type became more specific or gained ' +
        'a member; or the change is cosmetic, a parameter or type parameter renamed. Accept ' +
        'it by copying the `now` line into BASELINE_SIGNATURES with a comment above it ' +
        'naming the ticket and why every existing call still compiles. ' +
        'NARROWING — anything else: a parameter accepts less, became required, was added ' +
        'without `?` or removed; an overload removed or reordered; a type parameter ' +
        'constraint tightened; the return type wider, different, or missing a member. A ' +
        'callback parameter counts the other way round: one that is now handed less is a ' +
        'narrowing. If you cannot show every existing call and every use of the result ' +
        'still compiles, treat it as a narrowing. A narrowing is not re-frozen here: it ' +
        'breaks published add-ons and needs SDK_CONTRACT_VERSION to move, which happens ' +
        'only on the owner’s explicit go-ahead — see sdk/version.test.ts. Restore the ' +
        'source and return it to the lead as a finding; do not edit BASELINE_SIGNATURES ' +
        'or sdk/version.ts to match. ' +
        '`signature not frozen` is a function nobody recorded: copy its `now` line in with ' +
        'the ticket that published it — an addition breaks nobody, and recording it is ' +
        'what makes its later narrowing visible.'
    ).toEqual([]);
  });

  it('publishes nothing nobody decided to publish', () => {
    // The icons barrel is generated and republishes every icon on purpose, so its members
    // are derived rather than decided and adding one should cost nothing. Read from the
    // barrel rather than listed here, so this exemption cannot drift from what it exempts.
    const derived = new Set(namedReexports('icons.ts'));
    expect(
      derived.size,
      'no names parsed out of icons.ts — the exemption would then be empty, which is safe ' +
        'but means every new icon starts failing this gate for no reason'
    ).toBeGreaterThan(0);

    const found = undeclaredAdditions(
      { exports: exportsNow, props: {}, vocabularies: vocabulariesNow, types: typesNow },
      {
        exports: BASELINE_EXPORTS,
        props: {},
        vocabularies: BASELINE_VOCABULARIES,
        types: BASELINE_TYPE_EXPORTS
      },
      derived
    ).map(describeAddition);

    expect(
      found,
      'these names are on the published surface and no baseline records a decision to put ' +
        'them there. Adding a file under `sdk/host/` is enough to do this on its own: the ' +
        'barrel is globbed, so the export ships at `git add` time. Publishing is a one-way ' +
        'door — once an add-on imports one of these, taking it away is a break that costs a ' +
        '`SDK_CONTRACT_VERSION` bump — so it should be something somebody chose. If these ' +
        'should be public, add them to the baseline in this commit and the promise is on ' +
        'the record. If they should not, they want `sdk/host/seam/` or another directory ' +
        'the barrel generator does not glob. Neither costs a version bump: an addition ' +
        'breaks nobody, and this gate asks who decided rather than forbidding it.'
    ).toEqual([]);
  });

  describe('an add-on reaches the same names the typechecker showed it', () => {
    const indexNamed = namedReexports('index.ts');
    const addonNamed = namedReexports('addon.ts');

    it('read both barrels, so the comparison below is not vacuous', () => {
      // Either regex going blind — a barrel reformatted, a file renamed — would make every
      // difference disappear and the parity check read as a clean bill of health.
      expect(indexNamed.length, 'no named re-exports parsed out of index.ts').toBeGreaterThan(20);
      expect(addonNamed.length, 'no named re-exports parsed out of addon.ts').toBeGreaterThan(5);
    });

    it('re-exports the same barrels from both', () => {
      // `export * from './components'` and friends. A barrel dropped from one side takes
      // dozens of names with it at once, which is the loudest way this can go wrong and the
      // one a name-by-name diff would report as forty separate failures.
      const stars = starReexports('index.ts');
      expect(stars.length).toBeGreaterThan(3);
      expect(
        starReexports('addon.ts'),
        'index.ts and addon.ts re-export different barrels, so `@mica/sdk` means two ' +
          'different things depending on who is building'
      ).toEqual(stars);
    });

    it('declares every name index.ts has and addon.ts does not', () => {
      expect(
        undeclaredDivergence(indexNamed, addonNamed, [...SHELL_ONLY_BY_DESIGN, ...KNOWN_DRIFT]),
        'this name is on `@mica/sdk` when the typechecker resolves it and missing when a ' +
          '`core: false` add-on bundles it, so an add-on that imports it typechecks clean ' +
          'and fails at `vite build`. Add it to addon.ts, or — if it is shell-only on ' +
          'purpose — say so in SHELL_ONLY_BY_DESIGN.'
      ).toEqual([]);
    });

    it('declares every name addon.ts has and index.ts does not', () => {
      expect(
        undeclaredDivergence(addonNamed, indexNamed, [
          ...ADD_ON_ONLY_BY_DESIGN,
          ...RETYPED_FOR_ADD_ONS
        ]),
        'this name exists only inside an add-on bundle, so nothing in this tree ever ' +
          'compiles against it and no suite covers it'
      ).toEqual([]);
    });

    it('hands an add-on the same runtime values, not just the same source lines', () => {
      // The static check above reads the two files; this one reads the two modules, so a
      // divergence arriving through an `export *` barrel — where nothing is written down in
      // either file — is caught too. Types are absent here by construction.
      const declared = [...SHELL_ONLY_BY_DESIGN, ...KNOWN_DRIFT].filter(
        (n) => !n.startsWith('type ')
      );
      expect(
        undeclaredDivergence(
          exportsNow['@mica/sdk'],
          exportsNow['@mica/sdk (add-on bundle)'],
          declared
        )
      ).toEqual([]);
      expect(
        undeclaredDivergence(
          exportsNow['@mica/sdk (add-on bundle)'],
          exportsNow['@mica/sdk'],
          ADD_ON_ONLY_BY_DESIGN
        )
      ).toEqual([]);
    });

    it('hands an add-on the same types, not just the same source lines', () => {
      // The regex above reads `export type { ... } from` lines out of the two files. This
      // reads the same question off the resolved programs, so a type arriving through an
      // `export *` barrel — written down in neither file — is compared too, and a barrel
      // reformatted past the regex cannot take this arm down with it.
      const shellOnlyTypes = [...SHELL_ONLY_BY_DESIGN, ...KNOWN_DRIFT]
        .filter((n) => n.startsWith('type '))
        .map((n) => n.slice('type '.length));
      const addOnOnlyTypes = ADD_ON_ONLY_BY_DESIGN.filter((n) => n.startsWith('type ')).map((n) =>
        n.slice('type '.length)
      );

      expect(
        undeclaredDivergence(
          typedNow['@mica/sdk'].types,
          typedNow['@mica/sdk (add-on bundle)'].types,
          shellOnlyTypes
        ),
        'this type is on `@mica/sdk` when the typechecker resolves it and absent from the ' +
          'barrel a `core: false` add-on actually bundles, so `import type { ... }` in an ' +
          'add-on resolves in the editor and against nothing at build time'
      ).toEqual([]);
      expect(
        undeclaredDivergence(
          typedNow['@mica/sdk (add-on bundle)'].types,
          typedNow['@mica/sdk'].types,
          addOnOnlyTypes
        )
      ).toEqual([]);
    });

    it('reports an undeclared divergence, rather than merely being configured', () => {
      expect(undeclaredDivergence(['a', 'b'], ['a'], [])).toEqual(['b']);
      expect(undeclaredDivergence(['a', 'b'], ['a'], ['b'])).toEqual([]);
      expect(undeclaredDivergence(['a', 'type T'], ['a'], ['type T'])).toEqual([]);
    });
  });

  it('exports none of the shell trust-boundary setters from any entry point', () => {
    // Runtime, typechecker and barrel source, so an `export *` arrival, a type alias and a
    // literal re-export line are each caught by an arm that can see it.
    const entries = Object.keys(ENTRY_POINTS);
    expect(entries.length).toBeGreaterThan(3);
    const found = entries.flatMap((entry) =>
      NEVER_EXPORTED.filter(
        (name) => (exportsNow[entry] ?? []).includes(name) || (typesNow[entry] ?? []).includes(name)
      ).map((name) => `${entry}: ${name}`)
    );
    for (const file of ['index.ts', 'addon.ts']) {
      for (const name of namedReexports(file)) {
        if (NEVER_EXPORTED.includes(name)) found.push(`${file}: ${name}`);
      }
    }
    expect(
      found,
      "these are the shell's own — the add-on trust boundary the operator sets at boot, and " +
        "the plumbing behind every app's storage — and no app may call them. Import the " +
        'module by path instead; `NEVER_EXPORTED` says where each one lives.'
    ).toEqual([]);
  });

  describe('an add-on can still name every entry point', () => {
    const map = packageExports();

    it('read the exports map, so the comparisons below are not vacuous', () => {
      // An empty or absent map would make every assertion below pass over nothing — and
      // an absent one is itself the loudest possible break, since `@mica/sdk` then
      // resolves to nothing at all.
      expect(
        Object.keys(map).length,
        'sdk/package.json declares no exports map, or none this could parse — every check ' +
          'below is comparing against nothing'
      ).toBeGreaterThanOrEqual(4);
      expect(Object.keys(map)).toContain('.');
    });

    it('says of every frozen entry point whether it is published', () => {
      // The tie between the two halves. A fifth entry point added to `ENTRY_POINTS` above
      // has to be classified here — published under some subpath, or deliberately not —
      // rather than growing the frozen surface with nothing watching how it is reached.
      expect(
        [...Object.keys(SUBPATH_OF_ENTRY), ...UNPUBLISHED_BY_DESIGN].sort(),
        'an entry point is frozen above and neither published nor declared unpublished ' +
          'here, so nothing checks how an add-on reaches it'
      ).toEqual(Object.keys(ENTRY_POINTS).sort());
      expect(
        Object.keys(SUBPATH_OF_ENTRY).filter((entry) => UNPUBLISHED_BY_DESIGN.includes(entry)),
        'an entry point cannot be both published and unpublished'
      ).toEqual([]);
      expect(
        Object.keys(SUBPATH_OF_ENTRY).filter((entry) => ENTRY_FILES[entry] === undefined),
        'a subpath is declared for an entry point with no file, so it is checked against ' +
          '`./undefined`'
      ).toEqual([]);
    });

    it('publishes every entry point whose surface is frozen above', () => {
      expect(
        exportsMapProblems(
          map,
          SUBPATH_OF_ENTRY,
          ENTRY_FILES,
          UNPUBLISHED_BY_DESIGN,
          TOOLING_SUBPATHS
        ),
        "`sdk/package.json`'s `exports` map and the surface frozen in this file disagree. " +
          'Nothing in this repo resolves through that map — every consumer in-tree goes ' +
          'through a Vite alias or a tsconfig path — so a rename or a retarget here is ' +
          'invisible to `typecheck`, `test:unit`, `test:e2e` and `build`, and breaks every ' +
          'published add-on outright: the specifier resolves to nothing, before any ' +
          'question of what it exports. If the change is intended, move the declarations ' +
          'above it in the same commit and write the CHANGELOG entry under "Action ' +
          'required" naming the specifier an add-on author has to change.'
      ).toEqual([]);
    });

    it('names a file that is on disk, stylesheets included', () => {
      // The one thing asked of the `.css` entries, and the only one that would be right to
      // ask: they are out of contract (see the docblock), so their *contents* reach no
      // assertion in this file, but an entry naming a file that is not there is broken for
      // every consumer regardless of which side of that line it sits on.
      const missing = Object.entries(map)
        .filter(([, target]) => typeof target !== 'string' || !existsSync(join(SDK_DIR, target)))
        .map(([subpath, target]) => `${subpath} -> ${JSON.stringify(target)}`);

      expect(
        missing,
        'an `exports` entry names a file that does not exist, so the specifier resolves to ' +
          'nothing for anyone outside this repo'
      ).toEqual([]);
    });
  });

  /**
   * The assertions above pass over a surface that has not changed, so on a clean tree they
   * are a verified silence rather than a scan that happens to match nothing. These drive
   * the same differ with input this repo does not have — including a replay of the actual
   * ReactionBar break, which is the change that motivated the whole file.
   */
  describe('the check fires, rather than merely being configured', () => {
    const surface = (exports: Record<string, string[]>, props: Record<string, string[]> = {}) => ({
      exports,
      props
    });

    it('sees an export that is gone', () => {
      expect(
        breakingChanges(
          surface({ '@mica/sdk': ['Button'] }),
          surface({ '@mica/sdk': ['Button', 'ReactionBar'] })
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: ReactionBar (export removed)']);
    });

    it('lets an added export through', () => {
      expect(
        breakingChanges(
          surface({ '@mica/sdk': ['Button', 'Skeleton'] }),
          surface({ '@mica/sdk': ['Button'] })
        )
      ).toEqual([]);
    });

    // The widening arm (MICA-180). The pair above is the whole reason it exists: an
    // addition is not a break and must keep passing `breakingChanges`, so the question
    // "did anybody decide to publish this" needs its own check rather than a stricter
    // version of that one.
    it('sees an export nobody decided to publish', () => {
      expect(
        undeclaredAdditions(
          surface({ '@mica/sdk': ['Button', 'Skeleton'] }),
          surface({ '@mica/sdk': ['Button'] }),
          new Set()
        ).map(describeAddition)
      ).toEqual(['@mica/sdk: Skeleton (export added)']);
    });

    it('lets a name through once the baseline records it', () => {
      expect(
        undeclaredAdditions(
          surface({ '@mica/sdk': ['Button', 'Skeleton'] }),
          surface({ '@mica/sdk': ['Button', 'Skeleton'] }),
          new Set()
        )
      ).toEqual([]);
    });

    it('exempts a derived name, so a new icon costs nothing', () => {
      expect(
        undeclaredAdditions(
          surface({ '@mica/sdk': ['Button', 'PizzaIcon'] }),
          surface({ '@mica/sdk': ['Button'] }),
          new Set(['PizzaIcon'])
        )
      ).toEqual([]);
    });

    it('still reports a derived name that disappears, which is a removal', () => {
      // The exemption is one-directional on purpose: `derived` says "adding one of these
      // was nobody's decision", not "this name is outside the contract".
      expect(
        breakingChanges(
          surface({ '@mica/sdk': ['Button'] }),
          surface({ '@mica/sdk': ['Button', 'PizzaIcon'] })
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: PizzaIcon (export removed)']);
    });

    it('sees a vocabulary member nobody decided to publish', () => {
      expect(
        undeclaredAdditions(
          { exports: {}, props: {}, vocabularies: { ALL_PERMISSIONS: ['contacts', 'banking'] } },
          { exports: {}, props: {}, vocabularies: { ALL_PERMISSIONS: ['contacts'] } },
          new Set()
        ).map(describeAddition)
      ).toEqual(['ALL_PERMISSIONS: banking (vocabulary member added)']);
    });

    it('sees a type-only export nobody decided to publish', () => {
      expect(
        undeclaredAdditions(
          { exports: {}, props: {}, types: { '@mica/sdk': ['Note', 'Draft'] } },
          { exports: {}, props: {}, types: { '@mica/sdk': ['Note'] } },
          new Set()
        ).map(describeAddition)
      ).toEqual(['@mica/sdk: Draft (type export added)']);
    });

    it('replays the ReactionBar break of 2026-08-28', () => {
      // Props before: `counts`, `mine`, `onreact`, `onunreact`, `class`. After: `summary`,
      // `ontoggle`, `class`. The name `ReactionBar` is exported either way, which is
      // precisely why an export-name gate would have missed this.
      const before = { ReactionBar: ['class?', 'counts?', 'mine?', 'onreact', 'onunreact'] };
      const after = { ReactionBar: ['class?', 'ontoggle', 'summary?'] };
      const entry = { '@mica/sdk': ['ReactionBar'] };

      expect(
        breakingChanges(surface(entry, after), surface(entry, before)).map(describeBreak)
      ).toEqual([
        'ReactionBar: counts? (prop removed)',
        'ReactionBar: mine? (prop removed)',
        'ReactionBar: onreact (prop removed)',
        'ReactionBar: onunreact (prop removed)'
      ]);
    });

    it('sees a prop that was renamed', () => {
      const entry = { '@mica/sdk': ['Avatar'] };
      expect(
        breakingChanges(
          surface(entry, { Avatar: ['label?'] }),
          surface(entry, { Avatar: ['name?'] })
        ).map(describeBreak)
      ).toEqual(['Avatar: name? (prop removed)']);
    });

    it('sees a prop that lost its default, and says which', () => {
      const entry = { '@mica/sdk': ['Avatar'] };
      expect(
        breakingChanges(
          surface(entry, { Avatar: ['size'] }),
          surface(entry, { Avatar: ['size?'] })
        ).map(describeBreak)
      ).toEqual(['Avatar: size (prop lost its default)']);
    });

    it('lets an added prop, and a newly optional one, through', () => {
      const entry = { '@mica/sdk': ['Avatar'] };
      expect(
        breakingChanges(
          surface(entry, { Avatar: ['name?', 'size', 'tone'] }),
          surface(entry, { Avatar: ['name?', 'size'] })
        )
      ).toEqual([]);
      expect(
        breakingChanges(surface(entry, { Avatar: ['size?'] }), surface(entry, { Avatar: ['size'] }))
      ).toEqual([]);
    });

    it('refuses to skip a component that is still exported but no longer parses', () => {
      // The fail-open case: `publicComponents()` stops matching a barrel it used to read,
      // so twenty components drop out of the parsed set while every one of them is still
      // on `@mica/sdk`. Skipping them the way a genuinely deleted component is skipped
      // would retire half this gate in silence.
      expect(
        breakingChanges(
          surface({ '@mica/sdk': ['ReactionBar'] }, {}),
          surface({ '@mica/sdk': ['ReactionBar'] }, { ReactionBar: ['ontoggle'] })
        ).map(describeBreak)
      ).toEqual(['ReactionBar: its props (shape could not be read)']);
    });

    it('sees a type-only export that is gone', () => {
      // The MICA-182 case. `Note` has no runtime footprint, so the arm above passes over
      // it entirely and every other gate in this repo stays green while an add-on's
      // `import type { Note } from '@mica/sdk'` stops resolving.
      expect(
        breakingChanges(
          { ...surface({ '@mica/sdk': [] }), types: { '@mica/sdk': ['AppManifest'] } },
          { ...surface({ '@mica/sdk': [] }), types: { '@mica/sdk': ['AppManifest', 'Note'] } }
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: Note (type export removed)']);
    });

    it('sees a type-only export that was renamed, on the barrel an add-on bundles', () => {
      // A rename is a removal plus an addition, and only the removal is reported — which is
      // the correct half: the old name is what published code writes.
      const entry = '@mica/sdk (add-on bundle)';
      expect(
        breakingChanges(
          { ...surface({ [entry]: [] }), types: { [entry]: ['UIMessage'] } },
          { ...surface({ [entry]: [] }), types: { [entry]: ['Message'] } }
        ).map(describeBreak)
      ).toEqual([`${entry}: Message (type export removed)`]);
    });

    it('lets an added type-only export through', () => {
      // Additions pass on this axis for the same reason they pass on every other one — see
      // the header. A new exported type breaks nobody.
      expect(
        breakingChanges(
          { ...surface({ '@mica/sdk': [] }), types: { '@mica/sdk': ['Note', 'Reaction'] } },
          { ...surface({ '@mica/sdk': [] }), types: { '@mica/sdk': ['Note'] } }
        )
      ).toEqual([]);
    });

    it('reports every published type when an entry point stops resolving', () => {
      // The fail-open shape for this arm: the program builds but one barrel comes back with
      // nothing. Skipping an empty list the way the vocabulary arm does would turn a total
      // loss of the surface into silence.
      expect(
        breakingChanges(
          { ...surface({ '@mica/sdk': [] }), types: {} },
          { ...surface({ '@mica/sdk': [] }), types: { '@mica/sdk': ['Host', 'Note'] } }
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: Host (type export removed)', '@mica/sdk: Note (type export removed)']);
    });

    it('reads type-only exports out of the real program, not just out of a literal', () => {
      // Same reason as the props probe at the bottom: the differ above is driven with
      // literals, so something has to assert that the encoding those literals are written in
      // is what the live classifier actually produces. `Host` and `Note` are published types
      // with no runtime footprint, and `useTimer` is a published value — the split has to
      // put each on the right side.
      expect(typesNow['@mica/sdk']).toContain('Host');
      expect(typesNow['@mica/sdk']).toContain('Note');
      expect(typesNow['@mica/sdk']).not.toContain('useTimer');
      expect(exportsNow['@mica/sdk']).toContain('useTimer');
      // And `@mica/sdk/app` publishes two values and no types, which is a fact about the
      // entry point rather than an arm that failed to read it.
      expect(typesNow['@mica/sdk/app']).toEqual([]);
      expect(exportsNow['@mica/sdk/app'].length).toBeGreaterThan(0);
    });

    it('sees a member dropped from an exported vocabulary', () => {
      // The `'sound'` case: `ALL_PERMISSIONS` is still exported and still an array, so
      // every name-level check is satisfied, and a published manifest declaring the
      // removed permission keeps loading with its declaration quietly ignored.
      const entry = { '@mica/sdk': ['ALL_PERMISSIONS'] };
      expect(
        breakingChanges(
          { ...surface(entry), vocabularies: { ALL_PERMISSIONS: ['media', 'storage'] } },
          { ...surface(entry), vocabularies: { ALL_PERMISSIONS: ['media', 'sound', 'storage'] } }
        ).map(describeBreak)
      ).toEqual(['ALL_PERMISSIONS: sound (vocabulary member removed)']);
    });

    it('lets a member added to a vocabulary through', () => {
      const entry = { '@mica/sdk': ['ALL_PERMISSIONS'] };
      expect(
        breakingChanges(
          { ...surface(entry), vocabularies: { ALL_PERMISSIONS: ['media', 'music'] } },
          { ...surface(entry), vocabularies: { ALL_PERMISSIONS: ['media'] } }
        )
      ).toEqual([]);
    });

    it("sees a member dropped from a hook's return object", () => {
      // MICA-127, and the whole of MICA-188. `useTheme` is still exported, still a
      // function, still returns an object — every other arm of this file is satisfied — and
      // an add-on that wrote `const { setTheme } = useTheme()` now calls `undefined`.
      const entry = { '@mica/sdk': ['useTheme'] };
      expect(
        breakingChanges(
          { ...surface(entry), hooks: { useTheme: ['theme'] } },
          { ...surface(entry), hooks: { useTheme: ['setTheme', 'theme'] } }
        ).map(describeBreak)
      ).toEqual(['useTheme: setTheme (hook return member removed)']);
    });

    it("lets a member added to a hook's return object through", () => {
      // Additions pass on this axis for the same reason they pass on every other one. A
      // hook that starts returning something extra breaks nobody, and a gate that demanded
      // a version bump for it would be a gate somebody switches off.
      const entry = { '@mica/sdk': ['useTheme'] };
      expect(
        breakingChanges(
          { ...surface(entry), hooks: { useTheme: ['setTheme', 'seed', 'theme'] } },
          { ...surface(entry), hooks: { useTheme: ['setTheme', 'theme'] } }
        )
      ).toEqual([]);
    });

    it('reports a returned member that became optional, and not the reverse', () => {
      // MICA-434. Every add-on that destructured `setTheme` now holds a `T | undefined` it
      // never checked. The other direction hands it something it already handled.
      const entry = { '@mica/sdk': ['useTheme'] };
      expect(
        breakingChanges(
          { ...surface(entry), hooks: { useTheme: ['setTheme?'] } },
          { ...surface(entry), hooks: { useTheme: ['setTheme'] } }
        ).map(describeBreak)
      ).toEqual(['useTheme: setTheme (hook return member became optional)']);
      expect(
        breakingChanges(
          { ...surface(entry), hooks: { useTheme: ['setTheme'] } },
          { ...surface(entry), hooks: { useTheme: ['setTheme?'] } }
        )
      ).toEqual([]);
    });

    it('reports a member dropped from what a factory returns (MICA-400)', () => {
      // `createCrudStore` losing `error`: the export stays, `CrudStore` is published under
      // no name, and every add-on reading `error` gets `undefined`.
      const entry = { '@mica/sdk': ['createCrudStore'] };
      expect(
        breakingChanges(
          { ...surface(entry), factories: { createCrudStore: ['load', 'loaded'] } },
          { ...surface(entry), factories: { createCrudStore: ['error', 'load', 'loaded'] } }
        ).map(describeBreak)
      ).toEqual(['createCrudStore: error (factory return member removed)']);
      expect(
        breakingChanges(
          { ...surface(entry), factories: { createCrudStore: ['error?', 'load'] } },
          { ...surface(entry), factories: { createCrudStore: ['error', 'load'] } }
        ).map(describeBreak)
      ).toEqual(['createCrudStore: error (factory return member became optional)']);
      expect(
        breakingChanges(
          { ...surface(entry), factories: {} },
          { ...surface(entry), factories: { createCrudStore: ['error'] } }
        ).map(describeBreak)
      ).toEqual(['createCrudStore: what it returns (shape could not be read)']);
    });

    it('freezes what every published factory returns', () => {
      // The literal above is driven through a pure differ; this holds the encoding it is
      // written in to what the live checker actually produces, `error` included.
      expect(factoriesNow.createCrudStore).toContain('error');
      expect(factoriesNow.createPagedStore).toContain('error');
      expect(factoriesNow).not.toHaveProperty('byNewest');
    });

    it('reports a hook whose return shape stopped being readable', () => {
      // The fail-open shape: a hook still exported whose return type no longer has members
      // the checker can enumerate. Skipping it would leave a frozen shape unchecked with
      // nothing said, which is the failure AGENTS.md names.
      expect(
        breakingChanges(
          { ...surface({ '@mica/sdk': ['useTheme'] }), hooks: {} },
          { ...surface({ '@mica/sdk': ['useTheme'] }), hooks: { useTheme: ['theme'] } }
        ).map(describeBreak)
      ).toEqual(['useTheme: what it returns (shape could not be read)']);
    });

    it('freezes what every published hook returns', () => {
      // The other half, as with props and vocabularies: the literals above are driven
      // through a pure differ, so something has to assert that the encoding they are
      // written in is what the live checker actually produces.
      expect(hooksNow.useTheme).toContain('themeStore');
      expect(hooksNow.useAppLevels).toContain('back');
      expect(hooksNow.useService).toEqual(['call', 'id']);
      // `useTimer` returns an object of three functions, so it is here; a hook returning
      // nothing to enumerate would be absent rather than present-and-empty.
      expect(hooksNow.useTimer).toContain('every');
      const empty = Object.entries(hooksNow).filter(([, members]) => members.length === 0);
      expect(empty, 'a hook was frozen with no members, which checks nothing').toEqual([]);

      // **Scope**: every hook `@mica/sdk` publishes, not only the ones on `addon.ts`.
      // The add-on barrel is the smaller list — it is what an outside author reaches, and
      // freezing only that would leave every `core: true` app's hooks ungated for no gain,
      // since both barrels re-export the same `host/index.ts` and the parity block above
      // already keeps the two name lists together. `index.ts` is the superset, so scoping
      // to it covers `addon.ts` and costs nothing extra — except for the ten hooks `addon.ts`
      // re-types narrower (since 2026-10-19), which `breaks no add-on through the hooks its own
      // barrel types` reads off the add-on barrel itself.
      const addonHooks = Object.keys(typedNow['@mica/sdk (add-on bundle)'].hooks);
      expect(addonHooks.length).toBeGreaterThan(0);
      const missing = addonHooks.filter((hook) => !(hook in hooksNow));
      expect(
        missing,
        'a hook reaches the add-on barrel and not `index.ts`, so scoping this arm to ' +
          '`index.ts` no longer covers what an add-on can call'
      ).toEqual([]);
    });

    // MICA-185. The shape arm, driven the same way: literals through the pure differ, then
    // one assertion that the live reader produces the encoding those literals are written in.
    it('sees a field renamed on a published type the phone never reads', () => {
      // `AppTile` is the fixture: exported, typed by `defineApp`'s input, and read by no
      // in-tree consumer through the SDK — so `fg` becoming `glyph` typechecks clean. The
      // name `AppTile` survives, which is precisely why the type-name arm misses it.
      const entry = { '@mica/sdk': [] as string[] };
      const types = { '@mica/sdk': ['AppTile'] };
      expect(
        breakingChanges(
          { ...surface(entry), types, shapes: { AppTile: ['bg', 'glyph?'] } },
          { ...surface(entry), types, shapes: { AppTile: ['bg', 'fg?'] } }
        ).map(describeBreak)
      ).toEqual(['AppTile: fg? (type field removed)']);
    });

    it('sees a published union narrowed', () => {
      const entry = { '@mica/sdk': [] as string[] };
      const types = { '@mica/sdk': ['AppUpdateKind'] };
      expect(
        breakingChanges(
          { ...surface(entry), types, shapes: { AppUpdateKind: ['|newer'] } },
          { ...surface(entry), types, shapes: { AppUpdateKind: ['|newer', '|unordered'] } }
        ).map(describeBreak)
      ).toEqual(['AppUpdateKind: |unordered (type union member removed)']);
    });

    it('lets a field added to a type, and a union widened, through', () => {
      // The explicit answer on additions, stated as a test so it is a decision and not a
      // gap: silent, on the same terms as a new export, prop or hook member. See the differ
      // for the two cases that *do* break an add-on at its next build and why they are
      // still not this file's to report.
      const entry = { '@mica/sdk': [] as string[] };
      const types = { '@mica/sdk': ['AppKeybindInput', 'AppUpdateKind'] };
      expect(
        breakingChanges(
          {
            ...surface(entry),
            types,
            shapes: {
              AppKeybindInput: ['defaultKey', 'id', 'label', 'when'],
              AppUpdateKind: ['|newer', '|older', '|unordered']
            }
          },
          {
            ...surface(entry),
            types,
            shapes: {
              AppKeybindInput: ['defaultKey', 'id', 'label'],
              AppUpdateKind: ['|newer', '|unordered']
            }
          }
        )
      ).toEqual([]);
    });

    it('replays MICA-434: reports a field that became optional, and one that became required', () => {
      // The differ used to strip `?` before comparing, so `x: T` becoming `x?: T` — every
      // reader handed a `T | undefined` — passed in silence. A published type is read by
      // some add-ons and written by others, so both directions are breaks.
      const entry = { '@mica/sdk': [] as string[] };
      const types = { '@mica/sdk': ['CrudEvents'] };
      expect(
        breakingChanges(
          { ...surface(entry), types, shapes: { CrudEvents: ['list?'] } },
          { ...surface(entry), types, shapes: { CrudEvents: ['list'] } }
        ).map(describeBreak)
      ).toEqual(['CrudEvents: list (type field became optional)']);
      expect(
        breakingChanges(
          { ...surface(entry), types, shapes: { CrudEvents: ['list', 'remove'] } },
          { ...surface(entry), types, shapes: { CrudEvents: ['list', 'remove?'] } }
        ).map(describeBreak)
      ).toEqual(['CrudEvents: remove (type field became required)']);
      expect(
        breakingChanges(
          { ...surface(entry), types, shapes: { CrudEvents: [] } },
          { ...surface(entry), types, shapes: { CrudEvents: ['remove?'] } }
        ).map(describeBreak)
      ).toEqual(['CrudEvents: remove? (type field removed)']);
    });

    it('reports a type whose shape stopped being readable, once', () => {
      // Still published, no longer enumerable — `AppTile` rewritten as an index signature,
      // say. Every field would otherwise read as removed; one line names the real event.
      const entry = { '@mica/sdk': [] as string[] };
      expect(
        breakingChanges(
          { ...surface(entry), types: { '@mica/sdk': ['AppTile'] }, shapes: {} },
          { ...surface(entry), types: { '@mica/sdk': ['AppTile'] }, shapes: { AppTile: ['bg'] } }
        ).map(describeBreak)
      ).toEqual(['AppTile: its shape (shape could not be read)']);
      // And a type that is gone entirely is the `type export removed` line already, not a
      // second one about its shape.
      expect(
        breakingChanges(
          { ...surface(entry), types: { '@mica/sdk': [] }, shapes: {} },
          { ...surface(entry), types: { '@mica/sdk': ['AppTile'] }, shapes: { AppTile: ['bg'] } }
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: AppTile (type export removed)']);
    });

    it('freezes every literal-union parameter, literally (MICA-398)', () => {
      const live: Record<string, string[]> = Object.assign(
        {},
        ...Object.values(typedNow).map((entry) => entry.parameterUnions)
      );

      expect(
        Object.keys(live),
        'the reader found no literal-union parameter at all — it went blind, and the ' +
          'assertion below would compare nothing'
      ).toContain('MountedAddon.calls');
      expect(
        live,
        "a published method's literal-union parameter moved. A name dropped refuses every " +
          'add-on that passed it: restore it and return it to the lead as a finding. A name ' +
          'added is a decision: write it into BASELINE_PARAMETER_UNIONS with its ticket.'
      ).toEqual(BASELINE_PARAMETER_UNIONS);
      // The type is what an add-on compiles against; `RECORDED_HOOKS` is what `mountAddon`
      // actually records at run time. `mountAddon.ts` holds the two to each other at compile
      // time; this pins the list itself, so narrowing both together still fails here.
      expect([...RECORDED_HOOKS].sort(), '`RECORDED_HOOKS` moved — see the message above').toEqual(
        BASELINE_PARAMETER_UNIONS['MountedAddon.calls']
      );
      expect(sdkDev).not.toHaveProperty('RECORDED_HOOKS');
    });

    it('reads the shape of every published type out of the real program', () => {
      // The other half: the encoding the literals above are written in has to be what
      // `shapeMembers` actually produces for the live SDK. Memberships rather than whole
      // lists, since additions are allowed. The seven fixtures nothing in-tree consumes are
      // the ones asserted, because they are the ones `typecheck` would never speak for.
      expect(shapesNow.AppTile).toEqual(['bg', 'fg?']);
      expect(shapesNow.AppKeybindInput).toEqual(['defaultKey', 'id', 'label']);
      expect(shapesNow.CrudEvents).toContain('remove?');
      expect(shapesNow.AppManifestInput).toContain('name?'); // through `Omit<...> & {...}`
      expect(shapesNow.PagedListOptions).toContain('items'); // generic, read unresolved
      expect(shapesNow.AppUpdateKind).toEqual(['|newer', '|unordered']);
      // `PageReader` is a function type: nothing to freeze, so absent rather than empty —
      // and absent by that rule, not because the reader went blind on it.
      expect(shapesNow).not.toHaveProperty('PageReader');
      expect(typesNow['@mica/sdk']).toContain('PageReader');
      const empty = Object.entries(shapesNow).filter(([, members]) => members.length === 0);
      expect(empty, 'a type was frozen with no members, which checks nothing').toEqual([]);

      // Every type with no shape is one `shapeMembers` documents as unreadable by rule, so
      // a type that silently drops out of the arm has to be added to this list on purpose.
      const NO_SHAPE_BY_RULE = [
        // MICA-308: computed from a declaration type argument (a conditional over
        // `D['actions'][A]`, a mapped type over its action names), so there is nothing to
        // read until an add-on supplies `D` — the `Translate` case, generic rather than a
        // function. `AddonServiceDeclaration`, which they are computed from, is frozen.
        'AddonActionInput',
        'AddonActionOutput',
        'AddonHandlers',
        'AppComponent',
        'CancelTimer',
        'Catalog',
        'M3Tokens',
        'Messages',
        'PageReader',
        'Translate',
        'TranslateParams'
      ];
      const unshaped = [...typesNow['@mica/sdk'], ...typesNow['@mica/sdk/dev']].filter(
        (name) => !(name in shapesNow)
      );
      expect(
        unshaped,
        'a published type has no readable shape and is not on the list of types that have ' +
          'none by rule — either it stopped resolving, or it is a new kind of type this arm ' +
          'has to be taught'
      ).toEqual(NO_SHAPE_BY_RULE);

      // **Scope**: `index.ts` is the superset, as with hooks; this is the assertion that
      // scoping to it still covers every type the add-on barrel publishes.
      const addonShapes = Object.keys(typedNow['@mica/sdk (add-on bundle)'].shapes);
      expect(addonShapes.length).toBeGreaterThan(0);
      const missing = addonShapes.filter((name) => !(name in shapesNow));
      expect(
        missing,
        'a type reaches the add-on barrel and not `index.ts`, so scoping this arm to ' +
          '`index.ts` no longer covers what an add-on can name'
      ).toEqual([]);
    });

    // MICA-460. The signature arm, driven the same way: literals through the pure differ,
    // and `froze the signature of every published function` for the live reader.
    describe('a published signature', () => {
      const entry = '@mica/sdk (add-on bundle)';
      const frozen = { [entry]: { formatTime: ['(at: number) => string'] } };
      const changes = (now: Record<string, string[] | null>, exported = Object.keys(now)) =>
        signatureChanges({ [entry]: now }, frozen, { [entry]: exported }).map(
          describeSignatureChange
        );

      it('sees a parameter narrowed, and says where', () => {
        expect(changes({ formatTime: ['(at: 1 | 2) => string'] })).toEqual([
          [
            '@mica/sdk (add-on bundle) › formatTime: signature changed',
            '  overload 1 of 1',
            '    was: (at: number) => string',
            '    now: (at: 1 | 2) => string',
            '    at character 5: was «(at: number) => string» now «(at: 1 | 2) => string»'
          ].join('\n')
        ]);
      });

      it('sees a return type changed', () => {
        expect(changes({ formatTime: ['(at: number) => string | null'] })).toEqual([
          [
            '@mica/sdk (add-on bundle) › formatTime: signature changed',
            '  overload 1 of 1',
            '    was: (at: number) => string',
            '    now: (at: number) => string | null',
            '    at character 22: was «(at: number) => string» now «(at: number) => string | null»'
          ].join('\n')
        ]);
      });

      it('sees an overload removed, and an overload appended', () => {
        const two = { [entry]: { useService: ['(a: string) => void', '(b: number) => void'] } };
        const removed = signatureChanges(
          { [entry]: { useService: ['(a: string) => void'] } },
          two,
          { [entry]: ['useService'] }
        );
        expect(removed.map((c) => c.kind)).toEqual(['signature changed']);
        expect(describeSignatureChange(removed[0])).toContain('overloads: was 2, now 1');
        expect(describeSignatureChange(removed[0])).toContain('now: (none)');
        // Appended is a widening, and still a change: only a person can say so, with a comment.
        const appended = signatureChanges(
          { [entry]: { useService: ['(a: string) => void', '(b: number) => void', '() => void'] } },
          two,
          { [entry]: ['useService'] }
        );
        expect(appended.map((c) => c.kind)).toEqual(['signature changed']);
      });

      it('sees overloads reordered', () => {
        const two = { [entry]: { f: ['(a: string) => void', '(b: number) => void'] } };
        expect(
          signatureChanges(
            { [entry]: { f: ['(b: number) => void', '(a: string) => void'] } },
            two,
            { [entry]: ['f'] }
          ).map((c) => c.kind)
        ).toEqual(['signature changed']);
      });

      it('sees a published function nobody froze', () => {
        expect(
          changes({ formatTime: ['(at: number) => string'], formatYear: ['() => string'] })
        ).toEqual([
          '@mica/sdk (add-on bundle) › formatYear: signature not frozen\n    now: () => string'
        ]);
      });

      it('sees a function still exported that stopped being callable, or being readable', () => {
        expect(changes({}, ['formatTime'])).toEqual([
          '@mica/sdk (add-on bundle) › formatTime: no longer callable\n' +
            '    was: (at: number) => string'
        ]);
        expect(changes({ formatTime: null })).toEqual([
          '@mica/sdk (add-on bundle) › formatTime: signature could not be read\n' +
            '    was: (at: number) => string'
        ]);
      });

      it('leaves a function that is gone entirely to `export removed`', () => {
        expect(changes({}, [])).toEqual([]);
      });

      it('passes an unchanged signature', () => {
        expect(changes({ formatTime: ['(at: number) => string'] })).toEqual([]);
      });

      it('sorts every union, at every depth, and nothing else', () => {
        expect(canonicalSignature('(a: "b" | "a") => readonly ("y" | "x")[] | null')).toBe(
          '(a: "a" | "b") => null | readonly ("x" | "y")[]'
        );
        // Intersection and parameter order are what the declaration says, not the printer.
        expect(canonicalSignature('(b: B & A, a: string) => void')).toBe(
          '(b: B & A, a: string) => void'
        );
        expect(canonicalSignature('(a: string => void')).toBeNull();
      });
    });

    it('reads a vocabulary out of the real module, not just out of a literal', () => {
      // Same reason as the props probe below: the encoding the literals above are written
      // in has to be what `vocabularies()` actually produces for the live SDK.
      expect(vocabulariesNow.ALL_PERMISSIONS).toContain('media');
      expect(vocabulariesNow.ALL_PERMISSIONS).not.toContain('sound');
    });

    it('reports a deleted component once, not once per prop', () => {
      expect(
        breakingChanges(
          surface({ '@mica/sdk': [] }),
          surface({ '@mica/sdk': ['ReactionBar'] }, { ReactionBar: ['ontoggle', 'summary?'] })
        ).map(describeBreak)
      ).toEqual(['@mica/sdk: ReactionBar (export removed)']);
    });

    /**
     * MICA-395. The parser over each way a component in this tree declares its props, as
     * fixtures, so a form it misreads fails here rather than freezing a partial row. The
     * inline form is the one that did: `MessageBar` was frozen as `['value']`.
     */
    describe('reads every props form, or refuses it', () => {
      const svelte = (script: string) => `<script lang="ts">\n${script}\n</script>\n<div></div>`;

      it('an interface', () => {
        expect(
          propsOfSource(
            svelte(`interface Props { a: string; b?: number; onx: () => void }
  let { a, b = 2, onx }: Props = $props();`)
          )
        ).toEqual(['a', 'b?', 'onx']);
      });

      it('an inline type literal, every member and not just the first', () => {
        expect(
          propsOfSource(
            svelte(`let {
    value = $bindable(''),
    placeholder = undefined,
    onsend,
    above
  }: {
    value: string;
    placeholder?: string;
    onsend: () => void;
    /** Anything stacked above the row. */
    above?: Snippet;
  } = $props();`)
          )
        ).toEqual(['above', 'onsend', 'placeholder?', 'value?']);
      });

      it('a type argument on $props', () => {
        expect(
          propsOfSource(
            svelte(`let { a, b = { x: 1 } } = $props<{ a: string; b?: { x: number } }>();`)
          )
        ).toEqual(['a', 'b?']);
      });

      it('a renamed, a quoted and a rest entry', () => {
        expect(
          propsOfSource(
            svelte(
              `let { class: className = '', 'aria-label': ariaLabel, ...rest }: Props = $props();`
            )
          )
        ).toEqual(['...', 'aria-label', 'class?']);
      });

      it('no $props at all is no props, not a failure', () => {
        expect(propsOfSource(svelte(`const x = 1;`))).toEqual([]);
      });

      it('refuses props that are not destructured', () => {
        expect(propsOfSource(svelte(`const props: Props = $props();`))).toBeNull();
      });

      it('refuses a destructure that belongs to an earlier statement', () => {
        expect(
          propsOfSource(svelte(`let { a } = other;\n  let props: Props = $props();`))
        ).toBeNull();
      });

      it('refuses an entry that is not a destructure entry, rather than freezing part of it', () => {
        expect(isDestructureEntry('value: string;\n    placeholder?: string')).toBe(false);
        expect(isDestructureEntry("value = $bindable('')")).toBe(true);
        expect(isDestructureEntry("'aria-label': ariaLabel")).toBe(true);
        expect(isDestructureEntry('...rest')).toBe(true);
      });
    });

    it('reads props out of real components, so the parser is not asserted against itself', () => {
      // The differ above is driven with literals. This is the other half: the encoding
      // those literals are written in has to be what `propsOf` actually produces for a
      // file on disk, or the two halves agree with each other and with nothing else.
      //
      // Asserted as memberships rather than as whole lists, deliberately: an exact list
      // would fail every time somebody adds an optional prop, which this gate is on
      // record as allowing. What has to hold is that both encodings come out of a real
      // parse - a prop with a default, one without, and a rest element.
      expect(propsNow.ReactionBar).toContain('ontoggle'); // required: no default
      expect(propsNow.ReactionBar).toContain('class?'); // `class: className = ''`
      expect(propsNow.Screen).toContain('title');
      expect(propsNow.Button).toContain('...'); // `...rest`, forwarding attributes

      // And the encoding is well formed everywhere, so a component the parser mangles
      // into an unusable token cannot sit in the baseline looking like a checked one.
      const malformed = Object.entries(propsNow).flatMap(([component, props]) =>
        (props ?? [])
          // A hyphen is legal: `'aria-label': ariaLabel` is a public prop named `aria-label`.
          .filter((p) => !/^(?:\.\.\.|[A-Za-z_$][\w$-]*\??)$/.test(p))
          .map((p) => `${component}: ${p}`)
      );
      expect(malformed, 'the parser produced something that is not a prop name').toEqual([]);
    });

    // The `exports` map half. Same treatment: the assertions above run against the real
    // `sdk/package.json`, which today agrees with the frozen surface, so on a clean tree
    // they are a silence. These hand `exportsMapProblems` the four maps this repo does not
    // have and check it says so.
    const files = {
      '@mica/sdk': 'index.ts',
      '@mica/sdk (add-on bundle)': 'addon.ts',
      '@mica/sdk/app': 'app.ts'
    };
    const subpaths = { '@mica/sdk': '.', '@mica/sdk/app': './app' };

    it('sees a subpath that is gone', () => {
      expect(exportsMapProblems({ '.': './index.ts' }, subpaths, files, [])).toEqual([
        './app: not in the exports map, so `@mica/sdk/app` no longer resolves'
      ]);
    });

    it('sees a subpath pointed at a different file', () => {
      expect(
        exportsMapProblems({ '.': './addon.ts', './app': './app.ts' }, subpaths, files, [])
      ).toEqual([".: names ./addon.ts, but @mica/sdk's frozen surface is ./index.ts"]);
    });

    it('sees an entry point added with no frozen surface behind it', () => {
      // The target is never read from disk, only compared, so it is invented on purpose.
      expect(
        exportsMapProblems(
          { '.': './index.ts', './app': './app.ts', './shell': './somewhere/new-entry.ts' },
          subpaths,
          files,
          []
        )
      ).toEqual([
        './shell: an entry point no frozen surface covers — add it to ENTRY_POINTS and ' +
          'freeze what it publishes, or take it back out of the map'
      ]);
    });

    it('sees the deferred `addon.ts` decision being made in the map', () => {
      // Not a judgement on which way it should go — the point is that it stops being
      // silent. The map publishing `addon.ts` today would mean an add-on could reach a
      // second, smaller `@mica/sdk` that nothing declares, so it reports and names the
      // declaration to move.
      expect(
        exportsMapProblems(
          { '.': './index.ts', './app': './app.ts', './addon': './addon.ts' },
          subpaths,
          files,
          ['@mica/sdk (add-on bundle)']
        )
      ).toEqual([
        './addon: publishes ./addon.ts, which UNPUBLISHED_BY_DESIGN says this package does ' +
          'not publish. If that decision has been made, move @mica/sdk (add-on bundle) ' +
          'into SUBPATH_OF_ENTRY and say so in the CHANGELOG'
      ]);
    });

    it('refuses an entry shape it cannot read, rather than passing over it', () => {
      expect(
        exportsMapProblems(
          { '.': { default: './index.ts' }, './app': './app.ts' },
          subpaths,
          files,
          []
        )
      ).toEqual([
        '.: declared as {"default":"./index.ts"}, not a path — teach this gate the shape ' +
          'rather than leaving the entry unchecked'
      ]);
    });

    it('lets the stylesheets alone, whatever they are and however many', () => {
      // The out-of-contract half, asserted rather than asserted about. A stylesheet
      // added, renamed or rewritten reaches no contract check, which is what
      // `sdk/version.ts` requires of anything reading the design system.
      expect(
        exportsMapProblems(
          {
            '.': './index.ts',
            './app': './app.ts',
            './app.css': './app.css',
            './brand-new.css': './somewhere/else.css'
          },
          subpaths,
          files,
          []
        )
      ).toEqual([]);
    });

    it('pins a tooling subpath to its file, without freezing what the file says', () => {
      // MICA-312. Present and pointing where it should: nothing to say, whatever the config
      // inside it holds. Gone, or pointed elsewhere: named, because an author's own
      // `stylelint.config.js` imports it by that specifier.
      const tooling = { './stylelint': './checks/stylelint.config.js' };
      const base = { '.': './index.ts', './app': './app.ts' };
      expect(
        exportsMapProblems(
          { ...base, './stylelint': './checks/stylelint.config.js' },
          subpaths,
          files,
          [],
          tooling
        )
      ).toEqual([]);
      expect(exportsMapProblems(base, subpaths, files, [], tooling)).toEqual([
        "./stylelint: not in the exports map, so `@mica/sdk/stylelint` no longer resolves for the author's tooling that imports it"
      ]);
      expect(
        exportsMapProblems({ ...base, './stylelint': './lint.js' }, subpaths, files, [], tooling)
      ).toEqual([
        './stylelint: names "./lint.js", but the tooling it publishes is ./checks/stylelint.config.js'
      ]);
    });
  });
});
