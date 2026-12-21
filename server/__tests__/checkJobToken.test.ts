// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// scripts/check-job-token.sh decides whether a Forgejo job token is wider than the workflows
// need (MICA-458). These drive the real script with a fake `curl` that answers by URL, so the
// verdicts are exercised: each case is a token shape and the exit code it must produce.

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'check-job-token.sh');

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'check-job-token-'));
  // The last argument is the URL; `-o <file>` is where the body goes, and the status is
  // what `-w '%{http_code}'` would print. The answers come from the environment:
  //   FAKE_REPO_CODE / FAKE_PERMS   the control read
  //   FAKE_ADMIN_CODE               every administration endpoint
  const curl = join(dir, 'curl');
  writeFileSync(
    curl,
    `#!/bin/sh
out=
while [ $# -gt 1 ]; do
    [ "$1" = -o ] && out=$2
    shift
done
url=$1
case $url in
    */hooks | */keys | */actions/secrets | */collaborators)
        printf '{}' >"$out"
        printf '%s' "$FAKE_ADMIN_CODE"
        ;;
    *)
        printf '{"name":"r","permissions":%s}' "$FAKE_PERMS" >"$out"
        printf '%s' "$FAKE_REPO_CODE"
        ;;
esac
`
  );
  chmodSync(curl, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const WRITER = '{"admin":false,"push":true,"pull":true}';

function probe(env: Record<string, string> = {}) {
  const r = spawnSync('sh', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      TOKEN: 'job-token',
      GITHUB_SERVER_URL: 'https://forgejo.test',
      GITHUB_REPOSITORY: 'o/r',
      FAKE_REPO_CODE: '200',
      FAKE_PERMS: WRITER,
      FAKE_ADMIN_CODE: '403',
      ...env
    }
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('check-job-token.sh', () => {
  it('passes a repository-write token that administration endpoints refuse', () => {
    const { code, out } = probe();
    expect(out).toContain('administers nothing');
    expect(code).toBe(0);
  });

  it('accepts 401 and 404 as refusals as well as 403', () => {
    expect(probe({ FAKE_ADMIN_CODE: '404' }).code).toBe(0);
    expect(probe({ FAKE_ADMIN_CODE: '401' }).code).toBe(0);
  });

  it('fails a token that is an administrator', () => {
    const { code, out } = probe({ FAKE_PERMS: '{"admin":true,"push":true,"pull":true}' });
    expect(code).toBe(1);
    expect(out).toContain('is an administrator');
  });

  it('fails when an administration endpoint answers 200, naming it', () => {
    const { code, out } = probe({ FAKE_ADMIN_CODE: '200' });
    expect(code).toBe(1);
    expect(out).toContain('GET /hooks answered 200');
    expect(out).toContain('GET /actions/secrets answered 200');
  });

  it('fails a token that cannot push, since the workflows write', () => {
    const { code, out } = probe({ FAKE_PERMS: '{"admin":false,"push":false,"pull":true}' });
    expect(code).toBe(1);
    expect(out).toContain('cannot push');
  });

  it('fails the control read rather than reading every refusal as a pass', () => {
    // A dead token refuses everything; without the control that is indistinguishable
    // from a well-scoped one.
    const { code, out } = probe({ FAKE_REPO_CODE: '401', FAKE_ADMIN_CODE: '401' });
    expect(code).toBe(1);
    expect(out).toContain('control read answered 401');
    expect(out).not.toContain('refused');
  });

  it('fails when the answer carries no permissions to read', () => {
    const { code, out } = probe({ FAKE_PERMS: 'null' });
    expect(code).toBe(1);
    expect(out).toContain('no "permissions" object');
  });

  it('refuses to run without a token, a server or a repository', () => {
    for (const missing of ['TOKEN', 'GITHUB_SERVER_URL', 'GITHUB_REPOSITORY']) {
      const { code, out } = probe({ [missing]: '' });
      expect(code).toBe(2);
      expect(out).toContain('must all be set');
    }
  });
});
