// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { publishToGithub } from './lib/github-release.js';

/**
 * `node scripts/github-release.js v2026.12.27.2`, from `release.yml`: put a release that is out
 * on Forgejo on GitHub too. What it does, and why, is in `lib/github-release.js`.
 */
const tag = process.argv[2];
const { FORGEJO_TOKEN, RELEASES_TOKEN, GITHUB_SERVER_URL, GITHUB_REPOSITORY } = process.env;
if (!/^v\d{4}\.\d{2}\.\d{2}\.\d+$/.test(tag ?? '')) {
  console.error(`github-release: expected a CalVer tag like v2026.12.27.2, got ${tag || '(none)'}`);
  process.exit(1);
}

try {
  await publishToGithub({
    tag,
    repository: GITHUB_REPOSITORY,
    forgejo: { url: GITHUB_SERVER_URL, token: FORGEJO_TOKEN },
    githubToken: RELEASES_TOKEN
  });
} catch (error) {
  console.error(`::error title=Not on GitHub::${error.message}`);
  process.exit(1);
}
