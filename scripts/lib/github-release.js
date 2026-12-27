// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';

const SUMS = 'SHA256SUMS';
const GITHUB = 'https://api.github.com';
const GITHUB_UPLOADS = 'https://uploads.github.com';
/** The push mirror copies a tag as it is pushed. Five minutes is a mirror that is stuck. */
const TAG_TRIES = 30;
const TAG_WAIT_MS = 10_000;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Throw unless `SHA256SUMS` names every other file, and each one matches.
 *
 * @param {Map<string, Buffer>} files
 */
export function checkSums(files) {
  const sums = files.get(SUMS);
  if (!sums) throw new Error(`the release has no ${SUMS}`);
  const wanted = new Map(
    sums
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
      .filter(Boolean)
      .map(([, sum, name]) => [name, sum])
  );
  const names = [...files.keys()].filter((name) => name !== SUMS);
  if (names.length === 0) throw new Error(`the release holds nothing but ${SUMS}`);
  for (const name of names) {
    if (!wanted.has(name)) throw new Error(`${SUMS} does not name ${name}`);
    if (wanted.get(name) !== sha256(files.get(name))) throw new Error(`${name} fails ${SUMS}`);
  }
  for (const name of wanted.keys()) {
    if (!files.has(name)) throw new Error(`${SUMS} names ${name}, which the release lacks`);
  }
}

/** Whether CalVer tag `a` is newer than `b`. As numbers: `.10` comes after `.9`. */
export function isNewer(a, b) {
  const parts = (tag) => tag.replace(/^v/, '').split('.').map(Number);
  const [left, right] = [parts(a), parts(b)];
  const at = left.findIndex((part, i) => part !== right[i]);
  return at !== -1 && left[at] > right[at];
}

/**
 * Put a release that is out on the home Forgejo on GitHub too, with the same notes and files.
 *
 * Forgejo is where mica is built and released, and nobody outside can sign in to it. GitHub is
 * where the README, mica.gg and every owner look. The code reaches it by the push mirror, but a
 * mirror carries no releases: from the move on 2026-11-23 until this existed, "latest release"
 * there was a build from 2026-11-09.
 *
 * Safe to run again. A release already there with the same files is left alone, a draft from a
 * run that stopped halfway is replaced, and one holding different files is an error.
 *
 * @param {{ tag: string, repository: string, forgejo: { url: string, token: string },
 *   githubToken: string, fetch?: typeof fetch, sleep?: (ms: number) => Promise<unknown>,
 *   log?: (line: string) => void }} options
 */
export async function publishToGithub({
  tag,
  repository,
  forgejo,
  githubToken,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log
}) {
  const request = async (what, url, init, allowed = []) => {
    const response = await fetch(url, init);
    if (!response.ok && !allowed.includes(response.status)) {
      const body = (await response.text()).slice(0, 300);
      throw new Error(`${what}: ${new URL(url).host} answered ${response.status}: ${body}`);
    }
    return response;
  };

  const home = `${forgejo.url}/api/v1/repos/${repository}`;
  const homeAuth = { headers: { Authorization: `token ${forgejo.token}` } };
  const source = await (
    await request(`reading ${tag}`, `${home}/releases/tags/${tag}`, homeAuth)
  ).json();
  if (source.draft) throw new Error(`${tag} is still a draft on Forgejo`);
  const { commit } = await (
    await request(`reading the tag ${tag}`, `${home}/tags/${tag}`, homeAuth)
  ).json();

  const files = new Map();
  for (const { name } of source.assets) {
    // Basic, not the API's `token`: this is a page's address, and those take a token that way.
    const response = await request(
      `downloading ${name}`,
      `${forgejo.url}/${repository}/releases/download/${tag}/${encodeURIComponent(name)}`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`token:${forgejo.token}`).toString('base64')}`
        }
      }
    );
    files.set(name, Buffer.from(await response.arrayBuffer()));
  }
  checkSums(files);
  log(`${tag}: ${files.size} files from Forgejo, and they match ${SUMS}`);

  if (!githubToken) {
    throw new Error(
      'no GitHub token (secret RELEASES_TOKEN_GITHUB), so nothing was published there. ' +
        'scripts/deploy/README.md says how to make one.'
    );
  }
  const github = `${GITHUB}/repos/${repository}`;
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'release-publisher'
  };
  const send = (method, body) => ({ method, headers, body: JSON.stringify(body) });

  // Without the tag, GitHub would make one of its own on the default branch's newest commit.
  for (let attempt = 1; ; attempt += 1) {
    const response = await request(
      'looking for the tag',
      `${github}/commits/${encodeURIComponent(`refs/tags/${tag}`)}`,
      { headers },
      [404, 422]
    );
    if (response.ok) {
      const { sha } = await response.json();
      if (sha !== commit.sha) {
        throw new Error(`${tag} is ${sha} on GitHub and ${commit.sha} on Forgejo`);
      }
      break;
    }
    if (attempt === TAG_TRIES) throw new Error(`the mirror has not brought ${tag} to GitHub`);
    await sleep(TAG_WAIT_MS);
  }

  // The list, because a draft cannot be looked up by its tag.
  const releases = await (
    await request('listing releases', `${github}/releases?per_page=100`, { headers })
  ).json();
  const digests = (assets) =>
    assets
      .map(({ name, digest }) => `${name} ${digest}`)
      .sort()
      .join('\n');
  const ours = digests(
    [...files].map(([name, bytes]) => ({ name, digest: `sha256:${sha256(bytes)}` }))
  );
  for (const existing of releases.filter((release) => release.tag_name === tag)) {
    if (!existing.draft) {
      if (digests(existing.assets) !== ours) {
        throw new Error(`${tag} is already on GitHub with other files; not touching it`);
      }
      log(`${tag} is already on GitHub: ${existing.html_url}`);
      return existing.html_url;
    }
    log(`removing a draft of ${tag} that an earlier run left`);
    await request('removing the draft', `${github}/releases/${existing.id}`, {
      method: 'DELETE',
      headers
    });
  }

  // Everything goes on a draft, so nobody is offered a release with half its files.
  const draft = await (
    await request(
      'making the draft',
      `${github}/releases`,
      send('POST', { tag_name: tag, name: source.name, body: source.body, draft: true })
    )
  ).json();
  for (const [name, bytes] of files) {
    await request(
      `uploading ${name}`,
      `${GITHUB_UPLOADS}/repos/${repository}/releases/${draft.id}/assets?name=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: bytes
      }
    );
  }
  const uploaded = await (
    await request('checking the upload', `${github}/releases/${draft.id}`, { headers })
  ).json();
  if (digests(uploaded.assets) !== ours) {
    throw new Error(`GitHub does not hold the same files for ${tag}; left as a draft`);
  }

  // mica.gg links to "latest", so releasing an older tag by hand must not take it.
  const newest = releases.every(
    (release) =>
      release.draft || !/^v[\d.]+$/.test(release.tag_name) || isNewer(tag, release.tag_name)
  );
  const published = await (
    await request(
      'publishing',
      `${github}/releases/${draft.id}`,
      send('PATCH', { draft: false, make_latest: String(newest) })
    )
  ).json();
  log(`${tag} is on GitHub: ${published.html_url}`);
  return published.html_url;
}
