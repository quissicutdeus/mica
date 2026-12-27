// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The browser suite, and a trace of whatever failed in it.
 *
 *     node scripts/e2e.mjs [playwright's own arguments]
 *
 * Playwright records a trace as a test runs, so keeping one for a failure means recording
 * every test. That took over half of the suite's processor time, for recordings nobody
 * opens. So the suite runs without, and only the tests that failed run once more, recorded.
 *
 * The second run is for its trace alone. It is not a retry: the exit status is the first
 * run's, so a test that passes the second time is still a failure (web/playwright.config.ts,
 * `retries`), and is reported as one that does not fail every time.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const web = path.join(import.meta.dirname, '..');
const lastRun = path.join(web, 'test-results', '.last-run.json');
const traced = path.join('playwright-report', 'traced');
/** Past this many, something is broken for all of them and a few traces say what. */
const MAX_TRACED = 20;

const playwright = (args, env) =>
  spawnSync('playwright', ['test', ...args], {
    cwd: web,
    stdio: 'inherit',
    env: { ...process.env, ...env }
  });

const args = process.argv.slice(2);
// Playwright leaves the last run's file alone when it fails before its tests start.
rmSync(lastRun, { force: true });
const first = playwright(args, { PLAYWRIGHT_HTML_OPEN: 'never' });
if (first.error) throw first.error;
if (first.status === 0) process.exit(0);

const status = first.status ?? 1;
const failed = existsSync(lastRun)
  ? (JSON.parse(readFileSync(lastRun, 'utf8')).failedTests ?? [])
  : [];
// Interrupted, or no test failed (the build did, or no test matched): nothing to record.
if (first.signal || status > 1 || failed.length === 0) process.exit(status);

console.log(
  `\n${failed.length} failed. Running ${failed.length > MAX_TRACED ? `up to ${MAX_TRACED}` : 'those'} ` +
    'again, only to record a trace; the result above stands.\n'
);
const second = playwright([...args, '--last-failed', `--max-failures=${MAX_TRACED}`], {
  E2E_TRACE: '1',
  PLAYWRIGHT_HTML_OUTPUT_DIR: traced
});
if (second.status === 0) {
  console.log(
    '\nEverything passed the second time, so what failed does not fail every time. That is ' +
      'still a failure.'
  );
}
console.log(`\nThe traces are in web/${traced}: pnpm exec playwright show-report ${traced}`);
process.exit(status);
