// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MICA-399: the in-tree `core: false` apps type-check against the add-on barrel.
 *
 * `web/tsconfig.app.json` maps `@mica/sdk` to the shell's `index.ts` for the whole phone, so
 * Casino could call `useMail().addReceivedMail` and compile, while the same line in an outside
 * add-on, built against `addon.ts` and `addOnHooks.ts`'s narrowed types, does not.
 * `web/tsconfig.addons.json` re-checks those apps with the bare specifier on `addon.ts`.
 *
 * That project only protects what it lists, and a tsconfig cannot discover which manifests
 * say `core: false`. So this suite holds its `include` to `addOnIds()`, the discovery the
 * add-on build uses, in both directions, and holds `typecheck:web` to running it: a project
 * nothing runs would read as a pass.
 *
 * Proved when written: `useMail().addReceivedMail(...)` planted in `casino/store.ts` failed
 * this project with "Property 'addReceivedMail' does not exist" while `tsconfig.app.json`
 * passed it, and a type error planted in `casino/index.svelte` failed it too, so `.svelte`
 * files are loaded and not just `.ts`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { addOnIds } from '../web/scripts/addon-ids.js';

const WEB = join(__dirname, '..', 'web');
const CONFIG = join(WEB, 'tsconfig.addons.json');

// The TypeScript 6 API, as `publicSurface.test.ts` loads it; only its JSONC reader is used.
const ts = createRequire(join(__dirname, '..', 'package.json'))('typescript-ast-parser');

interface AddOnConfig {
  extends?: string;
  compilerOptions?: { paths?: Record<string, string[]> };
  include?: string[];
}

const config = (): AddOnConfig => {
  const read = ts.readConfigFile(CONFIG, (file: string) => readFileSync(file, 'utf8'));
  if (read.error) {
    throw new Error(
      `web/tsconfig.addons.json: ${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`
    );
  }
  return read.config as AddOnConfig;
};

describe('web/tsconfig.addons.json (MICA-399)', () => {
  it('resolves the bare `@mica/sdk` to the add-on barrel', () => {
    expect(config().compilerOptions?.paths?.['@mica/sdk']).toEqual(['../sdk/addon.ts']);
  });

  it('inherits the phone project, so it differs from it only where it says', () => {
    expect(config().extends).toBe('./tsconfig.app.json');
  });

  it('includes exactly the apps the add-on build discovers', () => {
    const ids = addOnIds(join(WEB, 'src', 'apps'));
    expect(ids.length).toBeGreaterThan(0);
    const expected = [
      'src/vite-env.d.ts',
      ...ids.flatMap((id) => [`src/apps/${id}/**/*.ts`, `src/apps/${id}/**/*.svelte`])
    ];
    expect(
      config().include,
      'web/tsconfig.addons.json `include` must list every `core: false` app, and only those'
    ).toEqual(expected);
  });

  it('is run by `typecheck:web`', () => {
    const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.check).toContain(
      'svelte-check --tsconfig ./tsconfig.addons.json --fail-on-warnings --tsgo'
    );
  });
});
