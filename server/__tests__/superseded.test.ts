// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// scripts/superseded.sh cancels a push run when a newer push run of the same workflow exists on
// the same branch, and never on doubt. These drive the real script with a fake `curl` that
// answers the list of runs from a file, takes or refuses the cancel, and writes down how it was
// called, so each case is a Forgejo answer and the verdict the run must reach.

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'superseded.sh');
const WORKFLOW = 'build-test.yml';

let dir: string;
const f = (name: string) => join(dir, name);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'superseded-'));
  // Arguments are `-sS --fail-with-body -K - -X <method> <url>`; the token arrives on stdin
  // as curl config. FAKE_LIST is the list body; FAKE_DOWN and FAKE_REFUSE make a GET or the
  // POST fail the way `--fail-with-body` does (non-zero, a message on stderr).
  writeFileSync(
    f('curl'),
    `#!/bin/sh
method=GET
prev=
for a in "$@"; do
    [ "$prev" != -X ] || method=$a
    prev=$a
    url=$a
done
printf '%s %s\\n' "$method" "$url" >>"$FAKE_CALLS"
cat >>"$FAKE_STDIN"
if [ "$method" = POST ]; then
    if [ -n "\${FAKE_REFUSE:-}" ]; then
        echo "curl: (22) The requested URL returned error: 403" >&2
        exit 22
    fi
    exit 0
fi
if [ -n "\${FAKE_DOWN:-}" ]; then
    echo "curl: (7) Failed to connect" >&2
    exit 7
fi
cat "$FAKE_LIST"
`
  );
  chmodSync(f('curl'), 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const n of ['calls', 'stdin']) writeFileSync(f(n), '');
});

// ID:WORKFLOW:BRANCH, newest first, as Forgejo lists them.
function listOf(...runs: string[]) {
  const body = {
    workflow_runs: runs.map((r) => {
      const [id, workflow_id, prettyref] = r.split(':');
      return {
        id: Number(id),
        index_in_repo: Number(id),
        workflow_id,
        prettyref,
        commit_sha: 'abcdef0123456789'
      };
    })
  };
  writeFileSync(f('list'), JSON.stringify(body));
}

function run(env: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    PATH: `${dir}:${process.env.PATH}`,
    TOKEN: 'secret-token',
    GITHUB_SERVER_URL: 'https://forgejo.test',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '50',
    GITHUB_REF: 'refs/heads/dev',
    GITHUB_EVENT_NAME: 'push',
    SUPERSEDED_WAIT: '0',
    FAKE_CALLS: f('calls'),
    FAKE_STDIN: f('stdin'),
    FAKE_LIST: f('list'),
    ...env
  };
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  const r = spawnSync('/bin/sh', [SCRIPT], { encoding: 'utf8', env: base as NodeJS.ProcessEnv });
  return {
    code: r.status,
    out: `${r.stdout}${r.stderr}`,
    calls: readFileSync(f('calls'), 'utf8')
  };
}

const cancelled = (calls: string) => /^POST .*\/runs\/50\/cancel$/m.test(calls);

describe('superseded.sh', () => {
  it('a newer push run on the same branch: cancels itself, names the newer run', () => {
    listOf(`52:${WORKFLOW}:dev`, `51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
    const r = run();
    expect(cancelled(r.calls)).toBe(true);
    // The stand-in's cancel kills nothing, so the step goes on to fail as it would if
    // Forgejo's did not either.
    expect(r.code).toBe(1);
    expect(r.out).toContain('::notice::Superseded by run #51');
    expect(r.out).toContain('::error::Forgejo said it cancelled this run');
    // The oldest newer run is named: it is the one queued behind this one.
    expect(r.out).not.toContain('#52');
  });

  it('keeps the token out of curl arguments and hands it over on stdin', () => {
    listOf(`51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
    const r = run();
    expect(r.calls).not.toContain('secret-token');
    expect(readFileSync(f('stdin'), 'utf8')).toContain('secret-token');
  });

  it('works the same on main', () => {
    listOf(`51:${WORKFLOW}:main`, `50:${WORKFLOW}:main`);
    expect(cancelled(run({ GITHUB_REF: 'refs/heads/main' }).calls)).toBe(true);
  });

  it('the newest run: carries on and never cancels', () => {
    listOf(`50:${WORKFLOW}:dev`, `49:${WORKFLOW}:dev`);
    const r = run();
    expect(r.code).toBe(0);
    expect(cancelled(r.calls)).toBe(false);
    expect(r.out).toContain('No newer push to dev');
  });

  it('a newer run on another branch or of another workflow: carries on', () => {
    listOf(
      `53:${WORKFLOW}:main`,
      `52:release.yml:dev`,
      `51:${WORKFLOW}:feature`,
      `50:${WORKFLOW}:dev`
    );
    const r = run();
    expect(r.code).toBe(0);
    expect(cancelled(r.calls)).toBe(false);
  });

  it('a pull request, a manual run, or another branch: routes out without asking Forgejo', () => {
    listOf(`51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
    for (const env of [
      { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/7/merge' },
      { GITHUB_EVENT_NAME: 'workflow_dispatch' },
      { GITHUB_REF: 'refs/heads/MICA-9' }
    ]) {
      const r = run(env);
      expect(r.code).toBe(0);
      expect(r.calls).toBe('');
    }
  });

  it('Forgejo not answering: carries on, and warns', () => {
    listOf();
    const r = run({ FAKE_DOWN: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::Couldn't ask Forgejo");
    expect(cancelled(r.calls)).toBe(false);
  });

  it('a list that is not JSON: carries on, and warns', () => {
    writeFileSync(f('list'), '<html>502</html>');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::Forgejo's list of runs didn't read as JSON");
    expect(cancelled(r.calls)).toBe(false);
  });

  it('a list of an unexpected shape: carries on, and does not cancel', () => {
    writeFileSync(f('list'), '{"message":"nope"}');
    const r = run();
    expect(r.code).toBe(0);
    expect(cancelled(r.calls)).toBe(false);
  });

  it('Forgejo refusing the cancel: carries on, and warns', () => {
    listOf(`51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
    const r = run({ FAKE_REFUSE: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('::warning::Forgejo refused to cancel');
  });

  it('no token: carries on, warns, and never asks', () => {
    listOf(`51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
    const r = run({ TOKEN: '' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('::warning::superseded: TOKEN');
    expect(r.calls).toBe('');
  });

  it('cancels on a PATH with no jq: only what the CI image has (curl, node, coreutils)', () => {
    // The CI image ships curl, node and Debian's base tools, and no jq. A host that happens
    // to have jq must not be what makes this pass, so the PATH is built from a short list.
    const bin = mkdtempSync(join(tmpdir(), 'superseded-ci-'));
    try {
      for (const t of ['tr', 'mktemp', 'rm', 'cat', 'sleep', 'node']) {
        const found = spawnSync('sh', ['-c', `command -v ${t}`], {
          encoding: 'utf8'
        }).stdout.trim();
        if (!found.startsWith('/')) throw new Error(`the host has no ${t}`);
        writeFileSync(join(bin, t), `#!/bin/sh\nexec ${found} "$@"\n`, { mode: 0o755 });
      }
      writeFileSync(join(bin, 'curl'), readFileSync(f('curl')), { mode: 0o755 });
      expect(spawnSync('sh', ['-c', 'command -v jq'], { env: { PATH: bin } }).status).not.toBe(0);
      listOf(`52:${WORKFLOW}:dev`, `51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
      const r = run({ PATH: bin });
      expect(r.out).not.toContain('is not installed');
      expect(r.out).toContain('::notice::Superseded by run #51');
      expect(cancelled(r.calls)).toBe(true);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('curl missing: carries on and warns, never cancels', () => {
    // A PATH holding only sh's own tools, none of them curl.
    const bin = mkdtempSync(join(tmpdir(), 'superseded-bin-'));
    try {
      for (const t of ['tr', 'mktemp', 'rm', 'cat', 'printf']) {
        const found = spawnSync('sh', ['-c', `command -v ${t}`], {
          encoding: 'utf8'
        }).stdout.trim();
        if (found.startsWith('/'))
          writeFileSync(join(bin, t), `#!/bin/sh\nexec ${found} "$@"\n`, { mode: 0o755 });
      }
      listOf(`51:${WORKFLOW}:dev`, `50:${WORKFLOW}:dev`);
      const r = run({ PATH: bin });
      expect(r.code).toBe(0);
      expect(r.out).toContain('::warning::superseded: curl is not installed');
      expect(existsSync(f('calls')) && readFileSync(f('calls'), 'utf8')).toBe('');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

// The workflow half: the script's guarantee that a deploy is never cancelled halfway is a
// property of how the jobs are wired, so it is held to the YAML too.
describe('build-test.yml wiring', () => {
  const yml = readFileSync(
    join(__dirname, '..', '..', '.forgejo', 'workflows', 'build-test.yml'),
    'utf8'
  );
  const jobs = yml.slice(yml.indexOf('\njobs:\n'));
  const block = (id: string) => {
    const m = new RegExp(`\\n  ${id}:\\n([\\s\\S]*?)(?=\\n  [a-z0-9-]+:\\n|$)`).exec(jobs);
    if (!m) throw new Error(`no job ${id}`);
    return m[1]!;
  };
  const ids = [...jobs.matchAll(/\n {2}([a-z0-9-]+):\n {4}name:/g)].map((m) => m[1]!);

  it('has a supersede job with no job-level if, whose script step is conditioned on a push', () => {
    const b = block('supersede');
    expect(b).not.toMatch(/\n {4}if:/);
    expect(b).toContain('scripts/superseded.sh');
    expect(b).toMatch(/\n {8}if: github\.event_name == 'push'\n/);
  });

  it('every other job needs supersede, so nothing starts before it has finished', () => {
    for (const id of ids.filter((i) => i !== 'supersede')) {
      expect(block(id), id).toMatch(/\n {4}needs: (supersede|\[supersede,)/);
    }
  });

  it('a deploy runs only after supersede succeeded', () => {
    for (const id of ['deploy-dev', 'deploy-main']) {
      expect(block(id), id).toContain("needs.supersede.result == 'success'");
    }
  });
});
