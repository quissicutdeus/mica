import { defineConfig, runnerImport, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * The add-on build, out of tree.
 *
 * This file is the standalone twin of micaOS's own `web/vite.addon.config.ts`, and it has
 * to be a twin rather than an import: the phone's config lives in the `web` workspace,
 * which an add-on author does not have. Everything the shell relies on about a bundle is
 * decided here — one self-contained ES chunk, its CSS inlined, the Chromium 103 lowering
 * applied, the `core: true` surface refused — so a change to this file changes what your
 * bundle *is*, not merely how fast it builds.
 *
 * micaOS's `web/src/lib/addonTemplate.test.ts` compares the two files knob for knob and
 * fails the phone's own build if they diverge, so the copy you are reading is checked
 * against the original rather than left to rot. That check runs in micaOS's repo, though,
 * not in yours: if you edit the build options below, you are on your own.
 */

const here = import.meta.dirname;

/**
 * No alias for `@mica/sdk` — the package resolves to the right barrel on its own.
 *
 * This used to be the most important line in the file. `@mica/sdk` names two different
 * barrels: `index.ts`, which the phone's shell builds against and which reaches modules
 * expecting to run in the shell's own JavaScript context, and `addon.ts`, whose host
 * facets talk `postMessage` because an add-on runs in a sandboxed iframe. The package's
 * `exports` map used to resolve `.` to the first of those, so every project like this one
 * had to alias its way to the second, correctly, forever.
 *
 * MICA-125 pointed `.` at `addon.ts` instead. The bare specifier is target-dependent by
 * nature and the map can only be right for one audience; the audience that reads a map
 * rather than writing an alias is the one outside micaOS's repo, which is you. The shell
 * aliases to its own barrel now, since it always has a Vite config to do it in.
 *
 * `requireIframeFacets()` below still checks the outcome rather than trusting it, and it
 * is worth keeping for that reason: it asserts the bundle really did get the iframe facet
 * set, whatever resolution happened to produce it.
 */
const MANIFEST = path.join(here, 'src/manifest.ts');
/** Your server half's declaration, when the add-on has one. See `emitServiceDeclaration()`. */
const SERVICE = path.join(here, 'src/service.ts');
/**
 * The resource folder your server half lives in, which `service.json` is written into. Rename
 * the folder and this line together.
 */
const SERVER_RESOURCE = path.join(here, 'my_addon_server');
const COMPONENT = path.join(here, 'src/index.svelte');
const WIDGET = path.join(here, 'src/widget.svelte');
/**
 * Your tablet root, when the add-on has one: mounted instead of `src/index.svelte` while the
 * tablet is on screen. See `addonEntry()`.
 */
const TABLET = path.join(here, 'src/tablet.svelte');
/**
 * The hook `bootAddOn` calls for you when it is handed a tablet root: which device is on
 * screen is `useDisplay().device`. `requireDeclaredPermissions()` counts it as if you had
 * imported it, so a tablet root needs `display` in your manifest's `permissions`.
 */
const TABLET_ROOT_READS = 'useDisplay';
/** Your server half, mocked for `pnpm dev`. Reached only by the development entry below. */
const MOCK = path.join(here, 'src/mock.ts');

/**
 * Comments out, before anything below reads a property out of the manifest.
 *
 * Not fastidiousness: the very first build of this template failed on its own sample
 * manifest, because the doc comment above `core: false` explains what `core: true` would
 * mean and a bare `/core:\s*true/` over the raw file found the prose. micaOS's own
 * discovery greps unstripped manifest text and has the same hole pointing the other way —
 * a `core: true` app whose comment mentions `core: false` reads as an add-on there. This
 * strips block comments and whole-line `//` comments, which is where prose lives; a `//`
 * inside a string (a URL in `description`) truncates its own line and no other, and no
 * property below is read from a line that could contain one.
 */
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/**
 * The add-on's id, read from the manifest text.
 *
 * Text, not an import: this runs while Vite is reading its config, long before anything
 * can compile a `.ts` file that imports Svelte components. micaOS's own add-on discovery
 * reads the same manifests the same way, for the same reason.
 */
function readManifest(): { id: string } {
  if (!fs.existsSync(MANIFEST)) {
    throw new Error(
      `[mica-addon] no manifest at ${MANIFEST} — an add-on is a manifest and a component.`
    );
  }
  const source = withoutComments(fs.readFileSync(MANIFEST, 'utf8'));

  /**
   * The boundary, enforced where it ships.
   *
   * AGENTS.md §2.7: `core: true` means "ships with the phone and cannot be uninstalled",
   * and it is what gates `@mica/sdk/core` — the raw NUI transport. Nothing outside
   * micaOS's own repo can be `core: true`: the Store installs `core: false` add-ons and
   * runs them in a sandboxed iframe. micaOS enforces this with a build plugin in a config
   * you do not have and a test that scans a directory you do not have, so it is enforced
   * here instead, in the file that travels with the template.
   *
   * Refusing anything that is not literally `core: false` — rather than only refusing
   * `core: true` — is deliberate: an omitted `core` is not a licence, it is a manifest
   * `defineApp` will reject anyway, and a value this cannot read is a value it must not
   * wave through.
   */
  if (/^\s*core:\s*true\s*,?\s*$/m.test(source)) {
    throw new Error(
      `[mica-addon] ${path.relative(here, MANIFEST)} declares \`core: true\`. An add-on built ` +
        `outside micaOS's own repo is always \`core: false\`: \`core: true\` means the app ships ` +
        `with the phone and cannot be uninstalled, and it is the flag that gates ` +
        `@mica/sdk/core (the raw NUI transport). The Store installs \`core: false\` bundles ` +
        `and runs them in a sandboxed iframe with no NUI at all, so a \`core: true\` bundle here ` +
        `would not gain the access it claims — it would simply be wrong about itself.`
    );
  }
  if (!/^\s*core:\s*false\s*,?\s*$/m.test(source)) {
    throw new Error(
      `[mica-addon] ${path.relative(here, MANIFEST)} does not declare \`core: false\`. It is a ` +
        `required manifest field and this build refuses to guess it.`
    );
  }

  const id = /^\s*id:\s*'([a-z][a-z0-9_]*)'/m.exec(source)?.[1];
  if (!id) {
    throw new Error(
      `[mica-addon] could not read \`id: '...'\` from ${path.relative(here, MANIFEST)}. It must be ` +
        `a single-quoted lower_snake_case literal — it is the bundle filename, the storage ` +
        `namespace, the event segment and the deep-link scheme, so it is read as text here ` +
        `rather than evaluated.`
    );
  }
  return { id };
}

const VIRTUAL = '\0mica-addon-entry';
const DEV_MOCK = '\0mica-addon-dev-mock';

/**
 * The entry point, synthesised rather than written into `src/`.
 *
 * It is four lines and every one of them is load-bearing in a way that is easy to get
 * subtly wrong by hand — the stylesheet import (the iframe has no `<link>` to load one
 * from), and `bootAddOn`, which installs the `postMessage` transport and the iframe facet
 * set before it mounts. Generating it keeps those out of the part of the project you edit.
 *
 * **Your manifest module is not imported here.** `bootAddOn` needs one field of it, `id`,
 * which `readManifest()` above has already read as text; the rest — the badge, `preload`,
 * the icon — is evaluated by the phone, never in the frame. Importing it anyway put all of
 * that code in your bundle, and a `badgeStore` written the documented way, with
 * `await import('@mica/sdk')` inside `lazyBadge`, made the bundler keep every export of the
 * SDK: in a single-chunk build a dynamic import is the module's whole namespace. micaOS's own
 * add-ons lost ~200 KB each to that before their build stopped importing the manifest too.
 *
 * **In development mode only** (`pnpm dev`), one more import comes first: a module that
 * installs `src/mock.ts` as your service, inside the frame. First, so the mock is in place
 * before any of your own modules run — a store that calls `useService` at module scope gets
 * the mock too. That module does import your manifest, for the mock's checks, so a dev bundle
 * is the bigger one. A production build never generates that import, and `refuseDevEntry()`
 * below refuses `@mica/sdk/dev` there however it is reached.
 */
function addonEntry(): Plugin {
  let development = false;
  return {
    name: 'mica-addon-entry',
    configResolved(config) {
      development = config.mode === 'development';
    },
    resolveId(source) {
      if (source.includes('mica-addon-dev-mock')) return DEV_MOCK;
      const i = source.indexOf('mica-addon-entry');
      return i === -1 ? null : VIRTUAL;
    },
    load(source) {
      if (source === DEV_MOCK) {
        // `@mica/sdk` first: `bootAddOn`'s module registers the iframe facet set, and the mock
        // wraps that set rather than replacing it, so any id but yours still reaches the phone.
        // The manifest goes with it: the mock answers only an id the phone would let this app
        // call, and throws on any other rather than working here and failing in game.
        return [
          `import '@mica/sdk';`,
          `import { installAddonMock } from '@mica/sdk/dev';`,
          `import manifest from ${JSON.stringify(MANIFEST)};`,
          `import mock from ${JSON.stringify(MOCK)};`,
          `installAddonMock(mock, manifest);`
        ].join('\n');
      }
      if (source !== VIRTUAL) return null;
      // A `src/widget.svelte` is the add-on's home-screen widget, handed to `bootAddOn` as
      // a second root. Declare `widget: { sizes: ['2x1'] }` in the manifest as well: that is
      // what tells the phone to boot it.
      const hasWidget = fs.existsSync(WIDGET);
      // A `src/tablet.svelte` is the root the phone mounts while the tablet is on screen,
      // with the same props `src/index.svelte` gets, and swaps back if the player changes
      // device. Without one, `src/index.svelte` is stretched to the tablet's frame. List
      // `'tablet'` in the manifest's `devices` and `'display'` in its `permissions`: the
      // first puts your icon on the tablet, the second is how the frame learns which
      // device it is on, and this build refuses a tablet root without it.
      const hasTablet = fs.existsSync(TABLET);
      const roots = [
        ...(hasWidget ? ['widget: Widget'] : []),
        ...(hasTablet ? ['tablet: Tablet'] : [])
      ];
      const mocked = development && fs.existsSync(MOCK);
      if (development && !mocked && fs.existsSync(SERVICE)) {
        this.warn(
          `[mica-addon] ${path.relative(here, SERVICE)} declares a server half and there is no ` +
            `${path.relative(here, MOCK)}, so in the demo phone every call to it fails: there is ` +
            `no FiveM server behind it. Write a mock with defineAddonMock from @mica/sdk/dev.`
        );
      }
      const manifest = `{ id: ${JSON.stringify(readManifest().id)} }`;
      return [
        ...(mocked ? [`import 'mica-addon-dev-mock';`] : []),
        `import '@mica/sdk/app.css';`,
        `import App from ${JSON.stringify(COMPONENT)};`,
        ...(hasWidget ? [`import Widget from ${JSON.stringify(WIDGET)};`] : []),
        ...(hasTablet ? [`import Tablet from ${JSON.stringify(TABLET)};`] : []),
        `import { bootAddOn } from '@mica/sdk';`,
        roots.length > 0
          ? `void bootAddOn(${manifest}, App, { ${roots.join(', ')} });`
          : `void bootAddOn(${manifest}, App);`
      ].join('\n');
    }
  };
}

// Matches the bare specifier and any subpath, so a file added under the package's `core`
// entry cannot reopen the gap.
const CORE_ENTRY_RE = /^@mica\/sdk\/core(\/.*)?$/;

/**
 * `@mica/sdk/core` is refused outright.
 *
 * `useNuiBridge` is the raw NUI transport: any registered callback, by name, including the
 * ones with server-side effects. It is reserved for `core: true` apps. The package's
 * `exports` map publishes `./core` — it has to, because the phone's own core apps resolve
 * through it — so an import of it typechecks in your editor and would otherwise reach
 * Rollup and fail with a generic "could not resolve". This turns that into the actual
 * rule, at build time, with the alternative named.
 *
 * Reach your own server through `useService(id).call(...)` instead: an add-on's own
 * service actions, scoped to your app id, which is the access this boundary is drawn to
 * leave you.
 */
function refuseCoreEntry(): Plugin {
  return {
    name: 'mica-refuse-core-entry',
    resolveId: {
      order: 'pre',
      handler(source) {
        if (!CORE_ENTRY_RE.test(source)) return null;
        this.error(
          `[mica-addon] an add-on may not import @mica/sdk/core — it is the raw NUI transport, ` +
            `reserved for core: true apps that ship with the phone. A core: false bundle runs in a ` +
            `sandboxed iframe with no NUI at all, so this import cannot work at runtime even if the ` +
            `build let it through. Reach your own server actions through useService(id) instead.`
        );
      }
    }
  };
}

// The dev entry point and any subpath, for the same reason as `CORE_ENTRY_RE`.
const DEV_ENTRY_RE = /^@mica\/sdk\/dev(\/.*)?$/;
/** The files behind it, however a specifier reached them — a relative path included. */
const DEV_FILE_RE = /\/sdk\/(dev\.ts|host\/iframe\/devMock\.ts)$/;
/**
 * The in-frame mock's runtime marker, `MICA_ADDON_MOCK_MARKER` in `@mica/shared/addonDev`.
 * Written out rather than imported: this file is read by Node before anything can compile one.
 */
const MOCK_MARKER = 'mica-addon-mock';

/**
 * `@mica/sdk/dev` is refused in every build but `pnpm dev`'s.
 *
 * It is the in-frame mock of your server half: it answers `useService` for your own id from
 * `src/mock.ts`, as a fake citizen, with whatever your mock decides. In a bundle a player
 * installs that would be a phone app quietly talking to itself instead of to your server —
 * every write lost, every read invented. So outside development mode it fails the build three
 * ways, each catching what the one before cannot:
 *
 * - the **specifier** `@mica/sdk/dev`, from any file of yours or of a dependency's;
 * - the **files** behind it, however they were reached, a deep relative path included;
 * - the **marker** the mock carries at run time, in the finished chunk — so a copy of the
 *   mock pasted into your own source, which neither check above can see, still fails.
 *
 * `pnpm build` is production mode; `pnpm dev` passes `--mode development`.
 */
function refuseDevEntry(): Plugin {
  let development = false;
  const refuse = (what: string): string =>
    `[mica-addon] ${what}, outside development mode. @mica/sdk/dev is the in-frame mock of your ` +
    `server half for \`pnpm dev\`; in a bundle a player installs it would answer your service ` +
    `itself instead of your server. Import it only from the dev entry this config generates.`;
  return {
    name: 'mica-refuse-dev-entry',
    configResolved(config) {
      development = config.mode === 'development';
    },
    resolveId: {
      order: 'pre',
      handler(source) {
        if (development || !DEV_ENTRY_RE.test(source)) return null;
        this.error(refuse(`'${source}' is imported`));
      }
    },
    transform: {
      order: 'pre',
      handler(_code, id) {
        if (development || !DEV_FILE_RE.test(id.split('?')[0].replaceAll('\\', '/'))) return null;
        this.error(refuse(`${id} is in the module graph`));
      }
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        if (development) return;
        for (const [file, chunk] of Object.entries(bundle)) {
          const text =
            chunk.type === 'chunk'
              ? chunk.code
              : typeof chunk.source === 'string'
                ? chunk.source
                : new TextDecoder().decode(chunk.source);
          if (text.includes(MOCK_MARKER)) {
            this.error(refuse(`${file} carries the mock's marker '${MOCK_MARKER}'`));
          }
        }
      }
    }
  };
}

/**
 * The bundle must actually contain the **iframe** facet set.
 *
 * `sdk/host/iframe/registerFacets` is pulled in by `bootAddOn` and by nothing else; it is
 * what makes `useContacts()`, `useSound()` and the rest resolve to `postMessage`-backed
 * twins instead of to shell-side modules that are not there. A graph that mounts your
 * component *without* it is an add-on whose every hook throws `host facet 'x' is not
 * loaded` at whoever opens it — so this asserts the positive rather than trusting that
 * resolution went the right way.
 *
 * It matters less than it did, now that `@mica/sdk` resolves to `addon.ts` through the
 * package rather than through an alias this file had to get right. It is kept because the
 * thing it checks is the outcome, not the mechanism: a `resolve.alias` added here later, a
 * dependency override, or a future change to the package's `exports` map would all show up
 * as the same failure.
 *
 * Note what it deliberately does **not** ban: `sdk/host/inProcess/createInProcessHost` and
 * `sdk/host/inProcess/system` are legitimately on the add-on graph. They are shell-free,
 * and `bootAddOn` builds its own host out of the first. Banning the directory by name is
 * the shape-matching mistake micaOS's `sdk/seam.test.ts` documents at length; the
 * classification is by what a module imports, not by where it sits.
 */
function requireIframeFacets(): Plugin {
  let seen = false;
  return {
    name: 'mica-addon-require-iframe-facets',
    buildStart() {
      seen = false;
    },
    transform(_code, id) {
      if (id.replace(/\\/g, '/').endsWith('/sdk/host/iframe/registerFacets.ts')) seen = true;
      return null;
    },
    generateBundle: {
      order: 'post',
      handler() {
        if (!seen) {
          this.error(
            `[mica-addon] this bundle does not contain the SDK's iframe facet set ` +
              `(sdk/host/iframe/registerFacets). An add-on that boots without it mounts fine ` +
              `and then throws "host facet 'x' is not loaded" on the first hook it uses. The ` +
              `usual cause is \`@mica/sdk\` having resolved to the package's \`index.ts\` ` +
              `(the shell barrel) rather than \`addon.ts\` — check for a \`resolve.alias\` ` +
              `or a dependency override redirecting it.`
          );
        }
      }
    }
  };
}

/** One capability your code reaches for, and the `@mica/sdk` import that discloses it. */
interface PermissionShortfall {
  hook: string;
  permission: string;
}

/**
 * The part of micaOS's `sdk/lib/permissionScan.ts` this build uses, plus the table it needs.
 *
 * Described here rather than imported as types: the SDK publishes no subpath for its build
 * helpers, so these files are reached by path (below) and TypeScript has nothing to follow.
 * Nothing rests on this description being right — the values are the SDK's own, and
 * `loadPermissionScan` refuses to continue if any of them is missing.
 */
interface SdkPermissionScan {
  table: Record<string, string | readonly string[] | null>;
  sdkImportNames: (source: string) => string[];
  declaredPermissions: (
    manifestSource: string
  ) => { ok: true; permissions: string[] } | { ok: false; reason: string };
  permissionShortfall: (
    imported: Iterable<string>,
    declared: Iterable<string>,
    table: Record<string, string | readonly string[] | null>
  ) => PermissionShortfall[];
  shortfallMessage: (
    appId: string,
    manifestPath: string,
    shortfall: readonly PermissionShortfall[]
  ) => string;
}

/**
 * micaOS's own permission derivation, loaded out of the `@mica/sdk` you installed.
 *
 * The package is located through the one specifier it publishes, so this holds wherever your
 * package manager put it. Each file below that point is found by path, since the SDK publishes
 * no specifier for it, and loaded through Vite's `runnerImport`, the same pipeline that is
 * about to compile it into your bundle. Not through Node's own `import()`: Node refuses to
 * strip types from a `.ts` file under `node_modules`, which is where an installed SDK lives,
 * so that failed for every author while passing against micaOS's own tree (MICA-461).
 *
 * Every failure here throws. There is no path through this function that returns a scanner
 * which checks nothing.
 */
async function loadPermissionScan(): Promise<SdkPermissionScan> {
  // `await` because Vite substitutes its own `import.meta.resolve` in a config file; Node's
  // returns a string, and awaiting one costs nothing either way.
  const entry = await Promise.resolve(import.meta.resolve('@mica/sdk'));
  const sdkRoot = path.dirname(fileURLToPath(entry));

  const load = async (relative: string): Promise<Record<string, unknown>> => {
    const file = path.join(sdkRoot, relative);
    if (!fs.existsSync(file)) {
      throw new Error(
        `[mica-addon] cannot check this add-on's permissions: ${file} is not there. That ` +
          `file is part of @mica/sdk and this build reads it to learn which imports need ` +
          `which permission. If your SDK is newer than this template, the file has moved — ` +
          `take the current template rather than deleting the check, which would let a ` +
          `manifest understate what your add-on does with nothing to notice.`
      );
    }
    const { module } = await runnerImport<Record<string, unknown>>(file, {
      configFile: false,
      logLevel: 'error',
      root: here
    });
    return module;
  };

  const table = (await load('permissions.ts')).PERMISSION_OF as SdkPermissionScan['table'];
  if (!table || Object.keys(table).length === 0) {
    throw new Error(
      `[mica-addon] @mica/sdk's permission table came back empty. Comparing against it ` +
        `would pass every manifest, so this build stops instead.`
    );
  }

  const scan = await load('lib/permissionScan.ts');
  const required = [
    'sdkImportNames',
    'declaredPermissions',
    'permissionShortfall',
    'shortfallMessage'
  ];
  for (const name of required) {
    if (typeof scan[name] !== 'function') {
      throw new Error(
        `[mica-addon] @mica/sdk's lib/permissionScan.ts does not export ${name}. This ` +
          `template is out of step with the SDK you installed; take the current one.`
      );
    }
  }

  return {
    table,
    sdkImportNames: scan.sdkImportNames as SdkPermissionScan['sdkImportNames'],
    declaredPermissions: scan.declaredPermissions as SdkPermissionScan['declaredPermissions'],
    permissionShortfall: scan.permissionShortfall as SdkPermissionScan['permissionShortfall'],
    shortfallMessage: scan.shortfallMessage as SdkPermissionScan['shortfallMessage']
  };
}

/**
 * Your manifest must not claim less than your code reaches for.
 *
 * `permissions` is what the Store shows a player before they install your add-on, and micaOS
 * asks them again when an update *widens* it. Declaring less than you use does not buy you
 * anything — the shell re-checks every permission against its own table before answering a
 * call, so an undeclared hook throws either way — it makes that disclosure untrue, and the
 * player meets the refusal as a toast in an app that told them it wanted nothing.
 *
 * micaOS's own add-on build runs this same check (MICA-205), and its test suite runs it
 * over every app in that repo. Neither of those can see your bundle, so it runs here too.
 * Declaring *more* than you use is fine, always — this only ever fails on less.
 *
 * ## Where the answer comes from
 *
 * The mapping from an `@mica/sdk` import to the permission it discloses is the SDK's, not
 * this file's: a copy of it here would be wrong the first time micaOS adds a hook. So the two
 * source files behind it are loaded out of the installed `@mica/sdk` at build time —
 * `permissions.ts` for the table and `lib/permissionScan.ts` for the derivation, which is the
 * very code micaOS's own build and test suite use.
 *
 * They are loaded **by path**, because the SDK publishes no specifier for either, and through
 * Vite's `runnerImport` rather than Node's `import()`, because Node will not strip types from
 * a `.ts` file under `node_modules` (MICA-461). micaOS's `sdk/packedTemplate.test.ts` builds
 * this template against the SDK as `pnpm pack` publishes it, installed into a real
 * `node_modules`, so the day either load stops working for an author it fails there.
 *
 * If micaOS ever moves either file, this build stops with the path it looked for. That is the
 * intended failure: a permission check that quietly does nothing is worse than none, because
 * a green build reads as a checked one.
 */
function requireDeclaredPermissions(): Plugin {
  /** Every name your source imports from `@mica/sdk`, and how many files were scanned. */
  const imported = new Set<string>();
  let scanned = 0;
  let sdk: SdkPermissionScan | undefined;

  /** Yours, as opposed to the SDK's or a dependency's: a real file under this project. */
  const isYours = (id: string): boolean => {
    const file = id.split('?')[0].replaceAll('\\', '/');
    const root = here.replaceAll('\\', '/');
    return file.startsWith(`${root}/`) && !file.includes('/node_modules/');
  };

  return {
    name: 'mica-addon-permissions',
    async buildStart() {
      imported.clear();
      scanned = 0;
      sdk = await loadPermissionScan();
    },
    transform: {
      // `pre`, so this reads each file's own source before the Svelte compiler rewrites it
      // and long before anything is minified. What it needs is the *names* you imported, and
      // by the time a bundle exists those are gone.
      order: 'pre',
      handler(code, id) {
        if (!isYours(id)) return null;
        scanned++;
        for (const name of sdk?.sdkImportNames(code) ?? []) imported.add(name);
        return null;
      }
    },
    generateBundle: {
      order: 'post',
      handler() {
        if (!sdk) {
          this.error(`[mica-addon] the permission scan did not load. This is a bug.`);
        }
        if (scanned === 0) {
          // The failure mode of a scanner is silence: if nothing matched, every manifest
          // "covers" an empty import list and this reports success on a bundle it never
          // looked at. Your entry imports src/index.svelte, so zero files means the
          // matching is broken, not that your app is small. src/manifest.ts is read as text
          // below for what it declares; the frame never imports it.
          this.error(
            `[mica-addon] the permission scan saw none of your source files, so it checked ` +
              `nothing. Refusing to report a pass it did not earn.`
          );
        }

        const declared = sdk.declaredPermissions(fs.readFileSync(MANIFEST, 'utf8'));
        if (!declared.ok) {
          this.error(
            `[mica-addon] ${path.relative(here, MANIFEST)}: ${declared.reason} This build ` +
              `refuses to guess what your add-on discloses.`
          );
        }

        const reads = new Set(imported);
        if (fs.existsSync(TABLET)) reads.add(TABLET_ROOT_READS);
        const shortfall = sdk.permissionShortfall(reads, declared.permissions, sdk.table);
        if (shortfall.length > 0) {
          const why = shortfall.some((need) => need.hook === TABLET_ROOT_READS)
            ? `\n\n${TABLET_ROOT_READS} is read for you because src/tablet.svelte exists: ` +
              `bootAddOn uses it to decide which root to mount.`
            : '';
          this.error(
            `[mica-addon] ${sdk.shortfallMessage(id, path.relative(here, MANIFEST), shortfall)}${why}`
          );
        }
      }
    }
  };
}

/**
 * Write your server half's declaration out as JSON, for the resource that registers it.
 *
 * `src/service.ts` is the one place a service is declared (MICA-308). The UI types its calls
 * from it, and your FiveM resource hands the same object to `exports.mica:RegisterService` —
 * but a Lua resource cannot read TypeScript, so this evaluates the file at build time and
 * writes what it exports as `<SERVER_RESOURCE>/service.json`, which `server.lua` loads. Edit
 * the `.ts`, rebuild, and both halves move together; there is no second copy to keep in step.
 *
 * Evaluated with Vite's own module runner, so it resolves exactly as your bundle does. That
 * is why `service.ts` imports from `@mica/shared/addonService` and nothing heavier: the
 * runner has no Svelte plugin, and that module imports nothing but `@mica/shared/schema`.
 *
 * Every failure stops the build. An invalid declaration throws inside `defineAddonService`
 * with the reason; an id outside your app's namespace would be refused by the phone and by
 * micaOS alike, so it is refused here first, where the fix is. An add-on with no
 * `src/service.ts` has no server half, and this does nothing.
 */
function emitServiceDeclaration(appId: string): Plugin {
  return {
    name: 'mica-addon-service-json',
    async buildStart() {
      if (!fs.existsSync(SERVICE)) return;
      this.addWatchFile(SERVICE);

      const { module } = await runnerImport<Record<string, unknown>>(SERVICE, {
        configFile: false,
        logLevel: 'error',
        root: here
      });
      const declarations = Object.values(module).filter(
        (value): value is { id: string; actions: unknown } =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { id?: unknown }).id === 'string' &&
          'actions' in value
      );
      if (declarations.length !== 1) {
        this.error(
          `[mica-addon] ${path.relative(here, SERVICE)} exports ${declarations.length} service ` +
            `declarations; it must export exactly one, made with defineAddonService. A second ` +
            `service wants its own file and its own resource folder.`
        );
      }
      const [declaration] = declarations;
      if (declaration.id !== appId && !declaration.id.startsWith(`${appId}_`)) {
        this.error(
          `[mica-addon] the service id '${declaration.id}' is not this add-on's. It must be ` +
            `'${appId}' (the manifest id) or start with '${appId}_': the phone refuses any ` +
            `other before a request is sent.`
        );
      }

      if (!fs.existsSync(SERVER_RESOURCE)) {
        this.error(
          `[mica-addon] ${path.relative(here, SERVICE)} declares a server half and there is no ` +
            `${path.relative(here, SERVER_RESOURCE)}/ to write its service.json into.`
        );
      }
      // `addonOutput<T>()` is `undefined` at run time, so `output` drops out here: the server
      // is handed the inputs it validates and nothing it would only have to ignore.
      const json = `${JSON.stringify(declaration, null, 2)}\n`;
      const target = path.join(SERVER_RESOURCE, 'service.json');
      if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== json) {
        fs.writeFileSync(target, json);
      }
    }
  };
}

/** Where `pnpm build` writes: the bundle you publish, and nothing else. */
const DIST = path.join(here, 'dist');
/** Where `pnpm dev` writes: the mock-carrying bundle and its catalog entry. Never published. */
const DIST_DEV = path.join(here, 'dist-dev');
/** `pnpm dev`'s catalog entry's name, `ADDON_DEV_ENTRY` in `@mica/shared/addonDev`. */
const DEV_ENTRY_FILE = 'mica-dev.json';

/**
 * A development build never writes into `dist/`.
 *
 * `pnpm dev`'s bundle carries the in-frame mock of your server half. Written to the same
 * `dist/<id>.js` that `pnpm build` writes, it would be one `cp dist/*` away from being
 * published: an add-on that answers its own service with invented data, in game. So
 * development mode builds into `dist-dev/` — this sets it, and refuses a run that pointed it
 * back at `dist/` — and a production build deletes any dev catalog entry it finds in `dist/`
 * before writing (`emptyOutDir` already empties the folder; this does not depend on it).
 */
function separateDevOutput(): Plugin {
  let development = false;
  let outDir = DIST;
  return {
    name: 'mica-addon-dev-out-dir',
    config: (_config, env) =>
      env.mode === 'development' ? { build: { outDir: path.relative(here, DIST_DEV) } } : null,
    configResolved(config) {
      development = config.mode === 'development';
      outDir = path.resolve(config.root, config.build.outDir);
      if (development && outDir === DIST) {
        throw new Error(
          `[mica-addon] a development build may not write to ${path.relative(here, DIST)}/: its ` +
            `bundle carries the in-frame mock and that folder is what you publish. It writes ` +
            `to ${path.relative(here, DIST_DEV)}/.`
        );
      }
    },
    buildStart() {
      if (development) return;
      for (const stale of [DEV_ENTRY_FILE, `${DEV_ENTRY_FILE}.tmp`]) {
        fs.rmSync(path.join(outDir, stale), { force: true });
      }
    }
  };
}

/**
 * `pnpm dev`'s catalog entry: `dist-dev/mica-dev.json`, beside the bundle it describes.
 *
 * The demo phone, opened with `?addonDev=<this server>`, reads this file to install your
 * add-on — the same `CatalogEntry` an operator's catalog lists, built the way micaOS builds its
 * own: your manifest is evaluated (with every Svelte component stubbed, since a manifest is
 * data), `version` falls back to `package.json`'s, and `sha256` is of the exact bytes written.
 * `bundleUrl` is relative, so it resolves against whichever loopback address served this file,
 * and carries the hash as a query so a rebuild is never answered from a browser's cache.
 *
 * The entry is checked with the SDK's own `isCatalogEntry` before it is written: one the phone
 * would drop is a build failure here, not an add-on that silently never appears.
 *
 * Development mode only. A production build writes no such file.
 */
function emitDevCatalogEntry(appId: string): Plugin {
  return {
    name: 'mica-addon-dev-catalog-entry',
    apply: (_config, env) => env.mode === 'development',
    async writeBundle(options) {
      const dir = options.dir ?? DIST_DEV;
      const bundleFile = `${appId}.js`;
      const bytes = fs.readFileSync(path.join(dir, bundleFile));
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      const stubSvelte: Plugin = {
        name: 'mica-addon-stub-svelte',
        enforce: 'pre',
        resolveId: (source) => (source.endsWith('.svelte') ? `\0stub:${source}` : null),
        load: (id) => (id.startsWith('\0stub:') ? 'export default function Stub() {}' : null)
      };
      const { module: manifestModule } = await runnerImport<{ default: Record<string, unknown> }>(
        MANIFEST,
        { configFile: false, logLevel: 'error', root: here, plugins: [stubSvelte] }
      );
      const manifest = manifestModule.default;

      const sdkRoot = path.dirname(
        fileURLToPath(await Promise.resolve(import.meta.resolve('@mica/sdk')))
      );
      const { module: catalog } = await runnerImport<{ isCatalogEntry?: (v: unknown) => boolean }>(
        path.join(sdkRoot, 'catalog.ts'),
        { configFile: false, logLevel: 'error', root: here }
      );
      if (typeof catalog.isCatalogEntry !== 'function') {
        this.error(
          `[mica-addon] @mica/sdk's catalog.ts does not export isCatalogEntry, so this build ` +
            `cannot check the dev catalog entry it writes. Take the current template.`
        );
      }
      // The catalog still speaks one `color` string, and the manifest carries only `tile`
      // since MICA-419 (2026-10-22). Flattened by the SDK's own `flattenTile`, so the dev
      // entry paints exactly what the installed app's tile does.
      const { module: tiles } = await runnerImport<{
        flattenTile?: (tile: { bg: string; fg?: string }) => string;
      }>(path.join(sdkRoot, 'manifest.ts'), { configFile: false, logLevel: 'error', root: here });
      if (typeof tiles.flattenTile !== 'function') {
        this.error(
          `[mica-addon] @mica/sdk's manifest.ts does not export flattenTile, so this build ` +
            `cannot write the dev catalog entry's colour. Take the current template.`
        );
      }
      const tile = manifest.tile as { bg: string; fg?: string } | undefined;

      const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')) as {
        version?: string;
      };
      const optional = (key: string) =>
        manifest[key] === undefined ? {} : { [key]: manifest[key] };
      const entry = {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version ?? pkg.version,
        description: manifest.description,
        bundleUrl: `${bundleFile}?v=${sha256.slice(0, 16)}`,
        sha256,
        color: tile ? tiles.flattenTile(tile) : undefined,
        permissions: manifest.permissions ?? [],
        ...optional('requires'),
        ...optional('devices'),
        ...optional('requiresNetwork'),
        ...optional('networkHosts'),
        ...optional('services'),
        ...optional('sdkContract')
      };
      if (!catalog.isCatalogEntry(entry)) {
        this.error(
          `[mica-addon] the dev catalog entry built from ${path.relative(here, MANIFEST)} is one ` +
            `the phone would drop: ${JSON.stringify(entry)}. Every field is read from the ` +
            `manifest; the phone needs an id, a name, a description, a version and a tile.`
        );
      }
      // Written aside and renamed, so the dev server never serves half a file.
      const target = path.join(dir, DEV_ENTRY_FILE);
      fs.writeFileSync(`${target}.tmp`, `${JSON.stringify(entry, null, 2)}\n`);
      fs.renameSync(`${target}.tmp`, target);
    }
  };
}

/**
 * Inline the CSS into the entry chunk.
 *
 * The Store hands the bundle to a sandboxed iframe as a `data:` module URL. There is no
 * document to put a `<link>` in and no server to fetch a sibling `.css` from, so a
 * stylesheet emitted as a separate asset is a stylesheet that never loads.
 *
 * `order: 'post'` because Vite's own `vite:css-post` plugin writes that asset in the post
 * stage; a normal-stage hook here runs before it exists and silently inlines an empty
 * string.
 */
function inlineCss(): Plugin {
  return {
    name: 'mica-addon-inline-css',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const cssFiles = Object.keys(bundle).filter((f) => f.endsWith('.css'));
        const css = cssFiles
          .map((f) => (bundle[f] as { source: string | Uint8Array }).source.toString())
          .join('\n');
        for (const f of cssFiles) delete bundle[f];
        const inject = `(function(){var s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);})();\n`;
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk' && chunk.isEntry) chunk.code = inject + chunk.code;
        }
      }
    }
  };
}

/**
 * No `__MICA_*__` identifier may survive into the output.
 *
 * `sdk/version.ts` reads two build-time globals behind `typeof` guards. Inside the add-on
 * iframe an unsubstituted identifier is simply undeclared, the guard holds, and the
 * fallback fires — so a missing `define` does not throw, it produces a bundle that is
 * confidently wrong about what it is running on. micaOS shipped exactly that for a while
 * (MICA-170). This fails the build instead.
 *
 * If a future SDK adds an identifier this does not know about, the fix is to add it to
 * `define` below with a value that is honest for an add-on — which is not automatically
 * the phone's, see that block.
 */
function noUnsubstitutedDefines(): Plugin {
  const IDENTIFIER = /__MICA_[A-Za-z0-9_]*__/g;
  return {
    name: 'mica-addon-no-unsubstituted-defines',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const [file, chunk] of Object.entries(bundle)) {
          const text =
            chunk.type === 'chunk'
              ? chunk.code
              : typeof chunk.source === 'string'
                ? chunk.source
                : new TextDecoder().decode(chunk.source);
          const found = [...new Set(text.match(IDENTIFIER) ?? [])];
          if (found.length > 0) {
            this.error(
              `[mica-addon] ${file} still contains unsubstituted build-time identifier(s): ` +
                `${found.join(', ')}. Inside the add-on iframe these are undeclared, so each one ` +
                `silently falls back to whatever default the SDK holds instead of failing. Add it ` +
                `to this config's \`define\` block with a value that is true for an add-on.`
            );
          }
        }
      }
    }
  };
}

const { id } = readManifest();

export default defineConfig({
  plugins: [
    addonEntry(),
    refuseCoreEntry(),
    refuseDevEntry(),
    // `pnpm dev` builds into `dist-dev/`, never `dist/`; `pnpm build` clears dev leftovers.
    separateDevOutput(),
    svelte(),
    requireIframeFacets(),
    // Its hook orders place it, not this line: `transform` at `pre` to read your source
    // before the Svelte compiler, `generateBundle` at `post` to judge a finished graph.
    requireDeclaredPermissions(),
    // Writes `my_addon_server/service.json` from `src/service.ts`; nothing in the bundle.
    emitServiceDeclaration(id),
    // `pnpm dev` only: `dist-dev/mica-dev.json`, the catalog entry the demo phone installs from.
    emitDevCatalogEntry(id),
    inlineCss(),
    // Last, deliberately — it reads the finished chunk text, including what `inlineCss()`
    // has prepended by then.
    noUnsubstitutedDefines()
  ],
  /**
   * Both identifiers are the **empty string**, and that is the honest value rather than an
   * oversight.
   *
   * `__MICA_VERSION__` is the running phone's CalVer build stamp. Your bundle is compiled
   * once and then loaded by whatever phone installs it, so at build time it genuinely does
   * not know. `''` is the encoding the SDK already gives to "not a version" — its
   * `lib/semver.ts` reads it as *not orderable* rather than folding it into "up to date" —
   * and `MICA_VERSION` is documented to be checked for truthiness before use.
   *
   * The number you *can* act on is `SDK_CONTRACT_VERSION`, a plain source constant in the
   * SDK that needs no `define` and is correct in every bundle however it was built.
   */
  define: {
    __MICA_VERSION__: JSON.stringify(''),
    __MICA_BUILD_INFO__: JSON.stringify(''),
    __MICA_BRANCH__: JSON.stringify('')
  },
  publicDir: false,
  resolve: {
    // No `@mica/sdk` alias: the package's own `exports` map resolves it to `addon.ts`.
    // See the note at the top of this file for why that was not always true.
    conditions: ['browser']
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    /**
     * FiveM's release CEF is Chromium 103 (AGENTS.md §6). `chrome92` is the floor micaOS's
     * own add-on build targets, deliberately below 103 rather than at it. Raising this
     * produces a bundle that runs in your browser and throws in game, and nothing in any
     * test suite — yours or micaOS's — can catch that.
     */
    target: 'chrome92',
    cssCodeSplit: false,
    /**
     * Always minified, and not only for size. The shell `encodeURIComponent`s this file
     * into a `data:` module URL on every open of your app; an unminified bundle is
     * measurably slower to boot.
     */
    minify: true,
    lib: {
      entry: { [id]: 'mica-addon-entry' },
      formats: ['es'],
      fileName: (_format, name) => `${name}.js`
    },
    rollupOptions: {
      treeshake: {
        /**
         * `marked` and `dompurify` reach an add-on only through the SDK's `renderMarkdown`
         * re-export. Neither declares `sideEffects: false`, so without this every add-on
         * carries a Markdown parser and a sanitiser whether or not it renders Markdown.
         * Both are pure on import.
         */
        moduleSideEffects: (moduleId: string) =>
          !/node_modules\/(marked|dompurify)\//.test(moduleId)
      },
      /**
       * One chunk, nothing shared. The iframe that loads this bundle has no `<script>` tag
       * and no import map for a second file, so a shared vendor chunk is a chunk that can
       * never be fetched. `codeSplitting: false` is rolldown's own option for it; the
       * rollup-era `inlineDynamicImports` / `manualChunks` do not do this on Vite 8.
       */
      output: { codeSplitting: false, preserveModules: false }
    }
  }
});
