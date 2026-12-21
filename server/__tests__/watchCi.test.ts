// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// scripts/watch-ci.sh decides whether a pushed commit is green. These drive the real script
// with a fake `curl` and `jq` in place of Forgejo's API: `curl` answers with the URL it was
// asked for (or a job's log), and `jq` prints the canned rows for that URL, as the script's
// filters would, so the verdict is exercised, not just configured. The fakes stand in for jq
// too because the CI image that runs this suite has none.

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'watch-ci.sh');
const SHA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'watch-ci-'));
  // `curl` prints the URL it was asked for, except a job's log, which is $FAKE_LOG or, with
  // FAKE_NO_LOG set, a refusal. `jq` prints the rows for that URL: this commit's runs
  // ($FAKE_RUNS), the newer commit's ($FAKE_RUNS_NEWER), the run's Supersede check job
  // ($FAKE_JOB, `id status`) or the push runs ($FAKE_PUSHES).
  const curl = join(dir, 'curl');
  writeFileSync(
    curl,
    `#!/bin/sh
for a in "$@"; do url=$a; done
case $url in
    */logs)
        [ -z "\${FAKE_NO_LOG:-}" ] || exit 22
        printf '%s' "\${FAKE_LOG:-}"
        ;;
    *) printf '%s\\n' "$url" ;;
esac
`
  );
  chmodSync(curl, 0o755);
  const jq = join(dir, 'jq');
  writeFileSync(
    jq,
    `#!/bin/sh
url=$(cat)
case $url in
    *head_sha=${NEWER}*) printf '%s' "\${FAKE_RUNS_NEWER:-}" ;;
    *head_sha=*) printf '%s' "\${FAKE_RUNS:-}" ;;
    */jobs) printf '%s' "\${FAKE_JOB:-}" ;;
    *event=push*) printf '%s' "\${FAKE_PUSHES:-}" ;;
esac
`
  );
  chmodSync(jq, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Row =
  | [id: number, status: string, conclusion: string, workflow: string]
  | [
      id: number,
      status: string,
      conclusion: string,
      workflow: string,
      event: string,
      branch: string
    ];
type Push = [id: number, index: number, sha: string, branch: string, workflow: string];

const tsv = (rows: (string | number)[][]) => rows.map((r) => r.join('\t') + '\n').join('');

interface Forgejo {
  newer?: Row[];
  job?: [id: number, status: string];
  log?: string;
  noLog?: boolean;
  pushes?: Push[];
}

function watch(rows: Row[], api: Forgejo = {}) {
  const r = spawnSync('sh', [SCRIPT, '-R', 'o/r', SHA], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_RUNS: tsv(rows),
      FAKE_RUNS_NEWER: tsv(api.newer ?? []),
      FAKE_JOB: api.job ? api.job.join('\t') + '\n' : '',
      FAKE_LOG: api.log ?? '',
      ...(api.noLog ? { FAKE_NO_LOG: '1' } : {}),
      FAKE_PUSHES: tsv(api.pushes ?? []),
      FORGEJO_TOKEN: 'test',
      WATCH_CI_INTERVAL: '0',
      WATCH_CI_QUIET: '2',
      WATCH_CI_POLLS: '6'
    }
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('scripts/watch-ci.sh verdict', () => {
  it('a failure superseded by a newer success passes, and is still printed as superseded', () => {
    const r = watch([
      [42746645805, 'completed', 'failure', 'Integration'],
      [42747553273, 'completed', 'success', 'Integration']
    ]);
    expect(r.code).toBe(0);
    const old = r.out.split('\n').find((l) => l.includes('42746645805'));
    expect(old).toBeDefined();
    expect(old).toContain('failure');
    expect(old).toContain('superseded');
    expect(r.out.split('\n').find((l) => l.includes('42747553273'))).not.toContain('superseded');
  });

  it('a success superseded by a newer failure fails', () => {
    const r = watch([
      [100, 'completed', 'success', 'Integration'],
      [200, 'completed', 'failure', 'Integration']
    ]);
    expect(r.code).toBe(1);
  });

  it('a newer run that is still running keeps the watch pending, not green', () => {
    const r = watch([
      [100, 'completed', 'failure', 'Integration'],
      [200, 'in_progress', 'none', 'Integration']
    ]);
    expect(r.code).toBe(1);
  });

  it('a lone failure fails', () => {
    expect(watch([[100, 'completed', 'failure', 'Integration']]).code).toBe(1);
  });

  it('a different workflow failing alongside a superseded one still fails', () => {
    const r = watch([
      [100, 'completed', 'failure', 'Integration'],
      [200, 'completed', 'success', 'Integration'],
      [150, 'completed', 'failure', 'Verify']
    ]);
    expect(r.code).toBe(1);
  });

  it('a higher id in a different workflow does not supersede', () => {
    const r = watch([
      [100, 'completed', 'failure', 'Verify'],
      [200, 'completed', 'success', 'Integration']
    ]);
    expect(r.code).toBe(1);
  });

  it('no runs at all fails', () => {
    expect(watch([]).code).toBe(1);
  });
});

describe('scripts/watch-ci.sh on a run the supersede check cancelled', () => {
  const B = 'build-test.yml';
  const cancelled: Row = [1881, 'completed', 'cancelled', B, 'push', 'dev'];
  const pushes: Push[] = [
    [1882, 804, NEWER, 'dev', B],
    [1881, 803, SHA, 'dev', B]
  ];
  const notice =
    '2026-12-21T07:18:28.1Z ::notice::Superseded by run #804 (bbbbbbb), a newer push to dev, ' +
    'which verifies and deploys everything this one would: this run cancels itself.\n';
  const newerGreen: Row[] = [[1882, 'completed', 'success', B, 'push', 'dev']];

  it('a logged supersede follows the newer commit and passes when it does', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      log: notice,
      pushes,
      newer: newerGreen
    });
    expect(r.err).not.toContain('FAILED');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`superseded by run #804 (${NEWER})`);
  });

  it('a logged supersede fails when the newer commit fails', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      log: notice,
      pushes,
      newer: [[1882, 'completed', 'failure', B, 'push', 'dev']]
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain('superseded by run #804');
  });

  it('a cancel by hand still fails, even with a newer push on the branch', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      log: '2026-12-21T07:18:28.1Z No newer push to dev: this run goes on.\n',
      pushes,
      newer: newerGreen
    });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('superseded by run');
    expect(r.err).toContain('NOT shown to be superseded');
  });

  it('a cancel that cannot be attributed still fails: no log, no newer push', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      noLog: true,
      pushes: [[1881, 803, SHA, 'dev', B]],
      newer: newerGreen
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('NOT shown to be superseded');
  });

  it('a run with no Supersede check job fails, even with a newer push on the branch', () => {
    const r = watch([cancelled], { pushes, newer: newerGreen });
    expect(r.code).toBe(1);
    expect(r.err).toContain('no Supersede check job');
  });

  it('with no log, a newer push run on the same branch is followed', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      noLog: true,
      pushes,
      newer: newerGreen
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`superseded by run #804 (${NEWER})`);
  });

  it('a notice naming a run on another commit fails', () => {
    const r = watch([cancelled], {
      job: [7801, 'cancelled'],
      log: notice.replace('bbbbbbb', 'ccccccc'),
      pushes,
      newer: newerGreen
    });
    expect(r.code).toBe(1);
  });

  it('a cancelled run that was not a push still fails', () => {
    const r = watch([[1881, 'completed', 'cancelled', B, 'workflow_dispatch', 'dev']], {
      job: [7801, 'cancelled'],
      log: notice,
      pushes,
      newer: newerGreen
    });
    expect(r.code).toBe(1);
  });
});
