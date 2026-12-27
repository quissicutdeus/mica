// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEPLOY, canRun, trialMissing } from './wrapperHarness';

/**
 * `scripts/deploy/deploy.sh`: the target it is given, the lock it shares with the smoke wrapper,
 * what a session may ask it for, and what each phase touches. The git is real, against a
 * repository made here. pnpm, podman, systemctl and python3 (the RCON reload) are stand-ins on
 * PATH that write down what they were asked; what the real ones answer is hoth's, and a real
 * deploy's. Each trial has an XDG_RUNTIME_DIR, a HOME and a deploy root of its own.
 */

const SCRIPT = join(DEPLOY, 'deploy.sh');
const trial = canRun(trialMissing(), 'the deploy script tests');

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mica-deploy-test-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const deploy = (args: string[]) => {
  const runtime = join(dir, `run${++n}`);
  spawnSync('mkdir', ['-p', runtime]);
  const r = spawnSync('sh', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: runtime, XDG_RUNTIME_DIR: runtime },
    timeout: 30_000
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, lock: join(runtime, 'mica-hoth.lock') };
};

describe.skipIf(!trial)('deploy.sh', () => {
  it.each([[[]], [['prod']], [['../main']], [['Dev']]])(
    'refuses a target that is not dev or main, before taking the lock: %j',
    (args) => {
      const r = deploy(args);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('usage');
      expect(existsSync(r.lock)).toBe(false);
    }
  );

  it("leaves the lock 0644 and empty, the shape the smoke wrapper accepts as this account's", () => {
    // /opt/fivem-<target> is not here, so the run ends at its `cd`, after the lock.
    if (existsSync('/opt/fivem-dev/server-data/vendor/mica')) return;
    const r = deploy(['dev']);
    expect(r.status).not.toBe(0);
    expect(statSync(r.lock).mode & 0o777).toBe(0o644);
    expect(readFileSync(r.lock, 'utf8')).toBe('');
  });
});

/** One box: an origin with `dev` at three commits, and a live checkout deployed at the first. */
const box = () => {
  const home = join(dir, `box${++n}`);
  const bin = join(home, 'fake');
  const origin = join(home, 'origin');
  const live = join(home, 'opt/fivem-dev/server-data/vendor/mica');
  for (const d of [bin, origin, join(home, 'bin'), join(home, 'opt/fivem-dev/server-data/vendor')])
    mkdirSync(d, { recursive: true });
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    XDG_RUNTIME_DIR: home,
    MICA_DEPLOY_ROOT: join(home, 'opt'),
    CALLS: join(home, 'calls'),
    GIT_CONFIG_NOSYSTEM: '1'
  };
  writeFileSync(env.CALLS, '');
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // `build` leaves a dist naming the commit it was built from; FAIL=resource|image breaks one.
  fake(
    'pnpm',
    `echo "pnpm $*" >>"$CALLS"
case $1 in build*) [ "$FAIL" != resource ] || exit 1
mkdir -p dist/server; git rev-parse HEAD >dist/server/server.js ;; esac`
  );
  // An image is a file holding its revision label, so a tag is a copy.
  fake(
    'podman',
    `echo "podman $1 $2" >>"$CALLS"
i=$HOME/image
case "$1 $2" in
  build*) [ "$FAIL" != image ] || exit 1
    for a; do case $a in org.opencontainers.image.revision=*) echo "\${a#*=}" >"$i.next" ;; esac; done ;;
  "image inspect") cat "$i.next" ;;
  tag*) cp "$i.next" "$i.local" ;;
esac`
  );
  fake('systemctl', 'echo "systemctl $*" >>"$CALLS"');
  fake('python3', 'echo reload >>"$CALLS"');
  writeFileSync(
    join(home, '.gitconfig'),
    `[user]\n name = t\n email = t@example.invalid\n[init]\n defaultBranch = dev\n` +
      `[url "${origin}"]\n insteadOf = git@forgejo-mica:quissicutdeus/mica.git\n`
  );
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };

  git(origin, 'init', '-q');
  mkdirSync(join(origin, 'scripts/deploy'), { recursive: true });
  writeFileSync(join(origin, '.gitignore'), 'dist\n');
  for (const f of ['smoke-release.sh', 'mica-smoke-release.sh', 'mica-dev.container'])
    writeFileSync(join(origin, 'scripts/deploy', f), f);
  const commits = ['one', 'two', 'three'].map((label) => {
    writeFileSync(join(origin, 'scripts/deploy/deploy.sh'), label);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', label);
    return git(origin, 'rev-parse', 'HEAD');
  });
  git(home, 'clone', '-q', origin, live);
  git(live, 'checkout', '-q', '--detach', commits[0]);
  mkdirSync(join(live, 'dist/server'), { recursive: true });
  writeFileSync(join(live, 'dist/server/server.js'), 'live\n');
  writeFileSync(join(home, 'opt/fivem-dev/.env'), 'RCON_PASSWORD=x\n');
  writeFileSync(join(home, 'image.local'), 'live\n');

  const read = (p: string) => readFileSync(join(home, p), 'utf8').trim();
  return {
    bin,
    commits,
    origin,
    git,
    /** Run it as sshd would, with what the session asked for. */
    ask: (request: string | null, extra: Record<string, string> = {}) => {
      writeFileSync(env.CALLS, '');
      const r = spawnSync('sh', [SCRIPT, 'dev'], {
        encoding: 'utf8',
        env: { ...env, ...extra, ...(request === null ? {} : { SSH_ORIGINAL_COMMAND: request }) },
        timeout: 30_000
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: read('calls') };
    },
    live: () => ({
      head: git(live, 'rev-parse', 'HEAD'),
      dist: readFileSync(join(live, 'dist/server/server.js'), 'utf8').trim(),
      image: read('image.local'),
      installed: existsSync(join(home, 'bin/mica-deploy.sh')) ? read('bin/mica-deploy.sh') : null
    })
  };
};

describe.skipIf(!trial)('deploy.sh, what a session may ask for', () => {
  const sha = 'a'.repeat(40);
  it.each([
    'main',
    'prepare',
    'deploy',
    `build ${sha}`,
    `deploy ${sha.slice(1)}`,
    `deploy ${sha} x`,
    `deploy ${sha.slice(1)};`,
    `deploy ${sha}\nid`,
    'deploy --upload-pack=id'
  ])('refuses %j before taking the lock', (request) => {
    const b = box();
    const r = b.ask(request);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('refused');
    expect(r.calls).toBe('');
    expect(b.live().dist).toBe('live');
  });

  it("refuses a commit that is not on the key's own branch", () => {
    const b = box();
    b.git(b.origin, 'checkout', '-qb', 'other');
    b.git(b.origin, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
    const r = b.ask(`deploy ${b.git(b.origin, 'rev-parse', 'HEAD')}`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('is not on dev');
    expect(b.live().head).toBe(b.commits[0]);
  });
});

describe.skipIf(!trial)('deploy.sh, prepare then deploy', () => {
  it('prepare builds and changes nothing live; deploy then puts it live without building', () => {
    const b = box();
    const before = b.live();
    const prepared = b.ask(`prepare ${b.commits[1]}`);
    expect(prepared.status, prepared.out).toBe(0);
    expect(prepared.out).toContain(`prepared dev @ ${b.commits[1]}`);
    expect(prepared.calls).toContain('pnpm build:nocheck');
    expect(prepared.calls).toContain('podman build');
    expect(prepared.calls).not.toMatch(/systemctl|reload|podman tag/);
    expect(b.live()).toEqual(before);

    const deployed = b.ask(`deploy ${b.commits[1]}`);
    expect(deployed.status, deployed.out).toBe(0);
    expect(deployed.out).toContain(`deployed dev @ ${b.commits[1]}`);
    expect(deployed.calls).not.toMatch(/pnpm|podman build/);
    expect(deployed.calls).toMatch(/restart mica-dev\.service[\s\S]*reload/);
    // The commit asked for, though the branch has moved on, and its own copy of this script.
    expect(b.live()).toEqual({
      head: b.commits[1],
      dist: b.commits[1],
      image: b.commits[1],
      installed: 'two'
    });
  });

  it('deploy builds for itself when what was prepared is another commit', () => {
    const b = box();
    expect(b.ask(`prepare ${b.commits[1]}`).status).toBe(0);
    const r = b.ask(`deploy ${b.commits[2]}`);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain('podman build');
    expect(b.live()).toMatchObject({ head: b.commits[2], dist: b.commits[2], image: b.commits[2] });
  });

  it("run by hand, with no request, deploys the branch's newest commit", () => {
    const b = box();
    const r = b.ask(null);
    expect(r.status, r.out).toBe(0);
    expect(b.live()).toMatchObject({ head: b.commits[2], dist: b.commits[2] });
  });

  it('an older commit never replaces a newer one', () => {
    const b = box();
    expect(b.ask(`deploy ${b.commits[2]}`).status).toBe(0);
    const r = b.ask(`deploy ${b.commits[1]}`);
    expect(r.status).toBe(0);
    expect(r.out).toContain('nothing to do');
    expect(b.live().head).toBe(b.commits[2]);
  });

  it.each(['resource', 'image'])('a failed %s build fails, and touches nothing live', (FAIL) => {
    const b = box();
    const before = b.live();
    for (const phase of ['prepare', 'deploy']) {
      const r = b.ask(`${phase} ${b.commits[1]}`, { FAIL });
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(`the build failed: ${FAIL}`);
      expect(r.calls).not.toMatch(/systemctl|reload/);
      expect(b.live()).toEqual(before);
    }
  });
});

/**
 * The half that talks to the game server, with the real python3 against a stand-in that speaks
 * RCON. The server is a process of its own, since the script is run synchronously. It answers
 * `micaschema status` with each of `statuses` in turn and then stays on the last; `silence` is
 * a command it drops, as FXServer does past its RCON limit.
 */
const python = canRun(
  spawnSync('python3', ['--version']).status === 0 ? null : '`python3` is not installed',
  "the deploy script's RCON tests"
);
const SERVER = `
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1], flush=True)
restart, statuses = sys.argv[1], sys.argv[2:]
while True:
    data, who = s.recvfrom(4096)
    command = data[9:].decode().split(" ", 1)
    reply = "Invalid password." if command[0] != "x" else ""
    if command[1:] == ["restart mica"] and not reply: reply = restart
    if command[1:] == ["micaschema status"]:
        reply = "[micaschema] last apply: " + (statuses.pop(0) if len(statuses) > 1 else statuses[0]) + "\\n"
    print(command[1], flush=True)
    if "silence" in reply: continue
    s.sendto(b"\\xff\\xff\\xff\\xffprint " + reply.encode(), who)
`;

describe.skipIf(!trial || !python)('deploy.sh, against a game server', () => {
  const deployTo = async (restart: string, ...statuses: string[]) => {
    const server = spawn('python3', ['-c', SERVER, restart, ...statuses]);
    let heard = '';
    server.stdout.on('data', (d: Buffer) => (heard += d.toString()));
    try {
      await vi.waitFor(() => expect(heard).toContain('\n'), { timeout: 10_000 });
      const [port] = heard.split('\n');
      const b = box();
      rmSync(join(b.bin, 'python3'));
      const r = b.ask(`deploy ${b.commits[1]}`, {
        MICA_DEPLOY_RCON_PORT: port,
        MICA_DEPLOY_POLL_SECONDS: '0.05'
      });
      await vi.waitFor(() => expect(heard).toContain('restart mica'), { timeout: 10_000 });
      return { ...r, heard: heard.split('\n').slice(1, -1) };
    } finally {
      server.kill('SIGKILL');
    }
  };

  it('restarts mica, applies the schema, and waits for the answer', async () => {
    const r = await deployTo('Stopping resource mica', 'running', 'up to date');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('the database is up to date');
    expect(r.out).toContain('deployed dev @');
    expect(r.heard.slice(0, 3)).toEqual(['restart mica', 'micaschema apply', 'micaschema status']);
  });

  it('asks again when the server drops a question', { timeout: 20_000 }, async () => {
    const r = await deployTo('Stopping resource mica', 'silence', 'up to date');
    expect(r.status, r.out).toBe(0);
    expect(r.heard.filter((c) => c === 'micaschema status')).toHaveLength(2);
  });

  it.each(['failed', 'differences remain', 'not run'])(
    'fails when the apply comes to "%s"',
    async (status) => {
      const r = await deployTo('Stopping resource mica', status);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(`micaschema apply: ${status}`);
      expect(r.out).not.toContain('deployed dev @');
    }
  );

  it('never applies a schema for a reload that did not happen', async () => {
    const r = await deployTo("Couldn't find resource mica.", 'up to date');
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('micaOS NOT reloaded');
    expect(r.heard).toEqual(['restart mica']);
  });
});
