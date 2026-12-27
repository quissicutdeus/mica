// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';

// `pnpm typecheck:tests` reads this suite (MICA-320), and the import below is untyped.
// @ts-expect-error -- a plain .js build script with no types.
import { checkSums, isNewer, publishToGithub } from '../../scripts/lib/github-release.js';

/**
 * `release.yml`'s `github` job runs after a release on `main` and nowhere else, so this is where
 * a break in it can be seen first. Both services are played here, by address.
 */
const TAG = 'v2026.12.27.2';
const REPO = 'someone/mica';
const SHA = 'a'.repeat(40);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const FILES: Record<string, string> = { 'mica.zip': 'the zip', 'mica-sdk.tgz': 'the sdk' };
const SUMS = Object.entries(FILES)
  .map(([name, text]) => `${sha256(text)}  ${name}\n`)
  .join('');
const ALL: Record<string, string> = { ...FILES, SHA256SUMS: SUMS };
const assetsOf = (files: Record<string, string>) =>
  Object.entries(files).map(([name, text]) => ({ name, digest: `sha256:${sha256(text)}` }));

interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  html_url: string;
  assets: { name: string; digest: string }[];
}

/** GitHub with `releases` on it, and Forgejo with TAG released holding `home`. */
const world = ({
  home = ALL,
  releases = [] as Release[],
  tagAfter = 0,
  tagSha = SHA,
  corrupt = false
} = {}) => {
  const calls: string[] = [];
  const latest: string[] = [];
  let asked = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = async (address: string, init: { method?: string; body?: unknown } = {}) => {
    const url = new URL(address);
    const method = init.method ?? 'GET';
    const route = `${method} ${url.host}${url.pathname}`;
    if (method !== 'GET') calls.push(`${method} ${url.pathname}${url.search}`);
    const github = `api.github.com/repos/${REPO}`;

    if (route === `GET forge.test/api/v1/repos/${REPO}/releases/tags/${TAG}`) {
      const assets = Object.keys(home).map((name) => ({ name }));
      return json({ draft: false, name: TAG, body: 'the notes', assets });
    }
    if (route === `GET forge.test/api/v1/repos/${REPO}/tags/${TAG}`) {
      return json({ commit: { sha: SHA } });
    }
    const file = /\/releases\/download\/[^/]+\/(.+)$/.exec(url.pathname)?.[1];
    if (url.host === 'forge.test' && file) return new Response(home[file]);
    if (route.startsWith(`GET ${github}/commits/`)) {
      asked += 1;
      return asked > tagAfter ? json({ sha: tagSha }) : json({}, 422);
    }
    if (route === `GET ${github}/releases`) return json(releases);
    if (route === `POST ${github}/releases`) {
      const made = { id: 9, tag_name: TAG, draft: true, html_url: 'https://gh/9', assets: [] };
      releases.push(made);
      return json(made, 201);
    }
    if (route === `POST uploads.github.com/repos/${REPO}/releases/9/assets`) {
      const text = corrupt ? 'cut short' : Buffer.from(init.body as Uint8Array).toString();
      const name = url.searchParams.get('name')!;
      releases.find(({ id }) => id === 9)!.assets.push(...assetsOf({ [name]: text }));
      return json({}, 201);
    }
    const id = Number(new RegExp(`${github}/releases/(\\d+)$`).exec(route)?.[1]);
    const release = releases.find((one) => one.id === id);
    if (release && method === 'DELETE') {
      releases.splice(releases.indexOf(release), 1);
      return new Response(null, { status: 204 });
    }
    if (release && method === 'PATCH') {
      const change = JSON.parse(String(init.body));
      latest.push(change.make_latest);
      release.draft = change.draft;
    }
    return release ? json(release) : json({ message: `unexpected ${route}` }, 500);
  };
  const run = (over: object = {}) =>
    publishToGithub({
      tag: TAG,
      repository: REPO,
      forgejo: { url: 'https://forge.test', token: 'home' },
      githubToken: 'away',
      fetch,
      sleep: async () => {},
      log: () => {},
      ...over
    });
  return { run, calls, latest, releases };
};

const old = (tag: string): Release => ({
  id: 1,
  tag_name: tag,
  draft: false,
  html_url: 'https://gh/1',
  assets: []
});

describe('putting a release on GitHub', () => {
  it('uploads every file to a draft, then publishes it as the latest', async () => {
    const { run, calls, latest, releases } = world({ releases: [old('v2026.11.09.28')] });
    await run();
    expect(calls).toEqual([
      `POST /repos/${REPO}/releases`,
      ...Object.keys(ALL).map((name) => `POST /repos/${REPO}/releases/9/assets?name=${name}`),
      `PATCH /repos/${REPO}/releases/9`
    ]);
    expect(latest).toEqual(['true']);
    expect(releases.at(-1)).toMatchObject({ draft: false, assets: assetsOf(ALL) });
  });

  it('does not take "latest" from a newer release', async () => {
    const { run, latest } = world({ releases: [old('v2026.12.27.10')] });
    await run();
    expect(latest).toEqual(['false']);
  });

  it('leaves a release that is already there alone', async () => {
    const { run, calls } = world({ releases: [{ ...old(TAG), assets: assetsOf(ALL) }] });
    await run();
    expect(calls).toEqual([]);
  });

  it('refuses to touch one that holds other files', async () => {
    const { run, calls } = world({ releases: [old(TAG)] });
    await expect(run()).rejects.toThrow('already on GitHub with other files');
    expect(calls).toEqual([]);
  });

  it('replaces a draft an earlier run left', async () => {
    const { run, calls } = world({ releases: [{ ...old(TAG), draft: true }] });
    await run();
    expect(calls[0]).toBe(`DELETE /repos/${REPO}/releases/1`);
  });

  it('waits for the mirror to bring the tag, and gives up in the end', async () => {
    await expect(world({ tagAfter: 3 }).run()).resolves.toBe('https://gh/9');
    const never = world({ tagAfter: Infinity });
    await expect(never.run()).rejects.toThrow('the mirror has not brought');
    expect(never.calls).toEqual([]);
  });

  it('stops when the tag is another commit there', async () => {
    const { run, calls } = world({ tagSha: 'b'.repeat(40) });
    await expect(run()).rejects.toThrow('on GitHub and');
    expect(calls).toEqual([]);
  });

  it('stops before GitHub when a file fails its checksum', async () => {
    const { run, calls } = world({ home: { ...ALL, 'mica.zip': 'something else' } });
    await expect(run()).rejects.toThrow('mica.zip fails SHA256SUMS');
    expect(calls).toEqual([]);
  });

  it('does not publish an upload that arrived wrong', async () => {
    const { run, latest } = world({ corrupt: true });
    await expect(run()).rejects.toThrow('left as a draft');
    expect(latest).toEqual([]);
  });

  it('fails, not skips, without a token', async () => {
    const { run, calls } = world();
    await expect(run({ githubToken: '' })).rejects.toThrow('RELEASES_TOKEN_GITHUB');
    expect(calls).toEqual([]);
  });
});

describe('checkSums', () => {
  const files = (entries: Record<string, string>) =>
    new Map(Object.entries(entries).map(([name, text]) => [name, Buffer.from(text)]));

  it('passes the files the sums were made from', () => {
    expect(() => checkSums(files(ALL))).not.toThrow();
  });

  it.each([
    ['no sums', FILES, 'no SHA256SUMS'],
    ['nothing else', { SHA256SUMS: '' }, 'nothing but'],
    ['a file it does not name', { ...ALL, extra: 'x' }, 'does not name extra'],
    [
      'a file that is missing',
      { 'mica.zip': 'the zip', SHA256SUMS: SUMS },
      'which the release lacks'
    ]
  ])('refuses %s', (_, entries, message) => {
    expect(() => checkSums(files(entries))).toThrow(message);
  });
});

it('isNewer reads a CalVer as numbers', () => {
  expect(isNewer('v2026.12.27.10', 'v2026.12.27.9')).toBe(true);
  expect(isNewer('v2026.12.27.9', 'v2026.12.27.10')).toBe(false);
  expect(isNewer('v2027.01.01.1', 'v2026.12.31.40')).toBe(true);
  expect(isNewer(TAG, TAG)).toBe(false);
});
