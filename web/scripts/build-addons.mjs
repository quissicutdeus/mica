// MICA-16 step 4: runs `vite.addon.config.ts` once per add-on id instead of once for all
// of them.
//
// The config's `build.rollupOptions.output.codeSplitting = false` is what makes each
// bundle self-contained (one chunk, no shared vendor/runtime chunk a `data:`-loaded add-on
// could never import) — but on Vite 8's rolldown build path, `codeSplitting: false` rejects
// more than one `lib.entry` outright ("multiple inputs are not supported when
// output.codeSplitting is false"). The brief's fallback for exactly this case: build once
// per id, selected by `ADDON_ID`, rather than all four in one Rollup/rolldown invocation.
//
// MICA-190: discovery is `scripts/addon-ids.js`, shared with `vite.addon.config.ts` rather
// than mirrored in both. The note that used to sit here said the dedupe had been tried and
// abandoned over `TS7016`, and that the fix if they drifted was proper JS module type
// support — `addon-ids.d.ts` is that.
//
// MICA-471: output directory and lock. The folder this script deletes and rewrites is
// `web/public/addons/` unless `MICA_BUILD_DIR=<dir>` is set, in which case it is
// `<dir>/addons` and the shell build (`vite.config.ts` reads the same variable) writes
// `<dir>/web`, so a scratch run shares nothing with the checkout. Whatever folder it is, the
// run holds an exclusive lock on it (`addon-build.js`): a second run aimed at the same
// folder waits and names the holder, or fails after `MICA_ADDONS_LOCK_TIMEOUT_MS` (default
// 300000). A `--watch` run holds the lock for its whole life, so a one-shot build that meets
// one fails at once instead of waiting. Everything after `--then` is a command run while the
// lock is still held (`pnpm build` puts the shell build there), so the folder cannot be
// emptied between the add-ons being built and the shell copying them.
//
//   MICA_BUILD_DIR=/tmp/scratch pnpm --filter ./web build
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, spawnSync } from 'child_process';
import { addOnIds } from './addon-ids.js';
import { acquireLock, addonsOutDir } from './addon-build.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const appsDir = path.join(webDir, 'src/apps');

const argv = process.argv.slice(2);
const thenAt = argv.indexOf('--then');
const thenCommand = thenAt === -1 ? [] : argv.slice(thenAt + 1);
const ownArgs = thenAt === -1 ? argv : argv.slice(0, thenAt);
const watch = ownArgs.includes('--watch');

const outDir = addonsOutDir(webDir);
const lock = await acquireLock(outDir, {
  mode: watch ? 'watch' : 'build',
  command: `${path.basename(process.argv[1])} ${argv.join(' ')}`.trim(),
  timeoutMs: Number(process.env.MICA_ADDONS_LOCK_TIMEOUT_MS) || 300_000
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
// `exit` fires on every path out of this process, a `process.exit(n)` included; the signal
// handlers turn a kill into an `exit`. Only SIGKILL skips them, and a dead pid is how the
// next run knows to clear what it left.
process.once('exit', () => lock.release());
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143]
]) {
  process.once(signal, () => process.exit(code));
}

fs.rmSync(outDir, { recursive: true, force: true });
const ids = addOnIds(appsDir);

if (watch) {
  // One `vite build --watch` per id, all running concurrently — a single one blocks
  // forever, so the one-at-a-time loop below (right for a one-shot build) can't drive it.
  // `ADDON_WATCH=1` tells `vite.addon.config.ts` to skip minification so a dev rebuild
  // stays readable; `pnpm build`/`build:addons` (no watch) minify for real.
  //
  // `--bypass-lock` (MICA-517): since 8.4, Vite refuses a second live `build` with the same
  // root, config file and mode, and these watchers are exactly that, so all but the first
  // exited with "Found another Vite build process" and one bundle reached the folder. The
  // ids are the only thing that differs, and Vite's lock cannot see them. Skipping it is
  // safe. The lock this script took above already allows one watch run per output folder,
  // and the add-on builds share nothing to protect: each writes only `<id>.js`, inlines and
  // deletes its CSS, and does not empty the folder while `ADDON_ID` is set
  // (`vite.addon.config.ts`). The lock lives in Vite's cache dir, and a build writes nothing
  // else there. The one-shot loop below runs one build at a time and keeps the check.
  const children = ids.map((id) =>
    spawn('vite', ['build', '-c', 'vite.addon.config.ts', '--watch', '--bypass-lock'], {
      cwd: webDir,
      stdio: 'inherit',
      env: { ...process.env, ADDON_ID: id, ADDON_WATCH: '1' },
      shell: process.platform === 'win32'
    })
  );

  // Left running, these four `vite --watch` processes outlive this script's own event
  // loop (nothing else keeps it alive) and orphan themselves the moment the parent — the
  // `concurrently` process `pnpm dev` starts this under — is killed, since child_process
  // spawn doesn't propagate a parent's signal to its children by default. Forwarding each
  // signal, and on a plain `exit` too, is what actually stops them alongside `vite`
  // (the "shell" side `pnpm dev` also runs).
  const stopAll = () => {
    for (const child of children) child.kill();
  };
  process.once('SIGINT', () => {
    stopAll();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    stopAll();
    process.exit(143);
  });
  process.once('exit', stopAll);
} else {
  for (const id of ids) {
    const result = spawnSync('vite', ['build', '-c', 'vite.addon.config.ts'], {
      cwd: webDir,
      stdio: 'inherit',
      env: { ...process.env, ADDON_ID: id },
      shell: process.platform === 'win32'
    });
    // `spawnSync` reports a signal-terminated child via `.signal` with `.status: null`,
    // not a nonzero status — `result.status !== 0` still catches that (`null !== 0`), and
    // `?? 1` gives `process.exit` a real code instead of `null` for it.
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  if (thenCommand.length > 0) {
    const [cmd, ...cmdArgs] = thenCommand;
    const result = spawnSync(cmd, cmdArgs, {
      cwd: webDir,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    process.exit(result.status ?? 1);
  }
}
