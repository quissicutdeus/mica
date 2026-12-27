// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { publishToGithub } from './lib/github-release.js';

/**
 * `node scripts/github-release.js <dir>`, from `release.yml`: put the release whose files are in
 * `<dir>/files`, and its notes in `<dir>/release-notes.md`, on GitHub. What it does, and why, is
 * in `lib/github-release.js`.
 */
const [dir] = process.argv.slice(2);
const { TAG, SHA, RELEASES_TOKEN, GITHUB_REPOSITORY } = process.env;

try {
  if (!dir) throw new Error('usage: github-release.js <dir>');
  if (!/^v\d{4}\.\d{2}\.\d{2}\.\d+$/.test(TAG ?? ''))
    throw new Error(`TAG is not a CalVer tag: ${TAG}`);
  if (!/^[0-9a-f]{40}$/.test(SHA ?? '')) throw new Error(`SHA is not a commit: ${SHA}`);
  const files = join(dir, 'files');
  await publishToGithub({
    tag: TAG,
    sha: SHA,
    notes: readFileSync(join(dir, 'release-notes.md'), 'utf8'),
    files: new Map(readdirSync(files).map((name) => [name, readFileSync(join(files, name))])),
    repository: GITHUB_REPOSITORY,
    githubToken: RELEASES_TOKEN
  });
} catch (error) {
  console.error(`::error title=Not on GitHub::${error.message}`);
  process.exit(1);
}
