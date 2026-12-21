// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HERMETIC } from './bashGuardHarness';

/**
 * `.claude/hooks/lane-checkout-guard.sh` refuses a lane's red proof in the shared main checkout:
 * breaking a file there on purpose, running a test, and putting it back while sibling lanes run
 * suites over the same tree. Three lanes did it on 2026-12-21 after reading the rule in
 * `lane-protocol`; this holds the mechanical version to its job.
 *
 * Each case feeds the hook the JSON the harness sends, with `CLAUDE_PROJECT_DIR` pointed at a
 * throwaway repo: `server/a.ts` tracked, `.claude/worktrees/lane-x/` a lane's tree. The payload
 * shapes are the ones logged from the real harness: the lead sends `agent_type: "lead"` and no
 * `agent_id`, a teammate its own `agent_type`, a subagent both.
 */

const HOOK = resolve('.claude/hooks/lane-checkout-guard.sh');
const BLOCKED = 2;

let root: string;
let wt: string;
let scratch: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'lane-guard-')));
  const git = (...args: string[]) =>
    spawnSync('git', ['-C', root, ...args], { env: HERMETIC, stdio: 'ignore' });
  git('init', '-q');
  mkdirSync(join(root, 'server'));
  writeFileSync(join(root, 'server/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'server/untracked.ts'), '');
  git('add', 'server/a.ts');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  wt = join(root, '.claude/worktrees/lane-x');
  mkdirSync(join(wt, 'server'), { recursive: true });
  writeFileSync(join(wt, 'server/a.ts'), 'export const a = 1;\n');
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'lane-guard-scratch-')));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

type Who = 'lead' | 'teammate' | 'subagent' | 'untyped';
const WHO: Record<Who, Record<string, string>> = {
  lead: { agent_type: 'lead' },
  teammate: { agent_type: 'ci' },
  subagent: { agent_type: 'general-purpose', agent_id: 'a96de3280ba8ce5bd' },
  untyped: {}
};

const run = (
  input: string,
  env: NodeJS.ProcessEnv = { ...HERMETIC, CLAUDE_PROJECT_DIR: root },
  hook = HOOK
) => {
  const r = spawnSync('/bin/sh', [hook], { input, env, encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr };
};

const bash = (command: string, who: Who = 'teammate', cwd = root) =>
  run(
    JSON.stringify({
      session_id: 's',
      cwd,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: command.replaceAll('@ROOT@', root).replaceAll('@SCRATCH@', scratch) },
      ...WHO[who]
    })
  );

const write = (file_path: string, who: Who = 'teammate') =>
  run(
    JSON.stringify({
      cwd: root,
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path, content: 'x' },
      ...WHO[who]
    })
  );

describe('the lane checkout guard is wired in', () => {
  it('is registered for Bash and Write in .claude/settings.json, and fails closed if missing', () => {
    const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const entry = settings.hooks.PreToolUse.find((e) =>
      e.hooks.some((h) => h.command.includes('.claude/hooks/lane-checkout-guard.sh'))
    );
    expect(entry, 'no PreToolUse entry runs lane-checkout-guard.sh').toBeDefined();
    expect(entry!.matcher.split('|').sort()).toEqual(['Bash', 'Write']);
    const command = entry!.hooks[0].command;
    // The registered command itself refuses when the wrapper is gone, rather than letting the
    // shell's 127 through as a non-blocking error.
    const gone = spawnSync('/bin/sh', ['-c', command], {
      input: '{}',
      env: { ...HERMETIC, CLAUDE_PROJECT_DIR: scratch },
      encoding: 'utf8'
    });
    expect(gone.status).toBe(BLOCKED);
    expect(gone.stderr).toMatch(/lane-checkout-guard\.sh is missing/);
  });
});

describe('who is judged', () => {
  const redProof = `cp server/a.ts server/a.ts.orig`;
  it.each<[Who, number]>([
    ['lead', 0],
    ['untyped', 0],
    ['teammate', BLOCKED],
    ['subagent', BLOCKED]
  ])('%s -> %i', (who, status) => {
    expect(bash(redProof, who).status).toBe(status);
  });

  it('never judges the lead, even on every refused shape at once', () => {
    const all = [
      'cp server/a.ts M.orig.tmp',
      'git show HEAD:server/a.ts > server/a.ts',
      'git stash',
      "sed -i 's/1/2/' server/a.ts && pnpm exec vitest run"
    ].join('; ');
    expect(bash(all, 'lead').status).toBe(0);
    expect(write(join(root, 'x.bak'), 'lead').status).toBe(0);
  });
});

describe('a lane in the main checkout', () => {
  it.each([
    // Cody, 2026-12-21 18:18: the backup landed in the repo root through the worktree's ../../..
    [
      'a backup reached through cd into a worktree',
      'W=.claude/worktrees/lane-x && cd $W && cp server/a.ts ../../../M.orig.tmp'
    ],
    ['a backup beside the file', 'cp server/a.ts server/a.ts.bak'],
    ['a backup by mv', 'mv server/a.ts server/a.ts~'],
    ['a backup by redirect', 'cat server/a.ts > a.orig'],
    ['a backup by tee', 'cat server/a.ts | tee server/a.backup'],
    ['a backup it cannot place', 'cd "$SOMEWHERE" && cp a.ts a.ts.orig'],
    // The restore half: Fox's shape, and a backup copied back.
    ['a restore from HEAD by redirect', 'git show HEAD:server/a.ts > server/a.ts'],
    ['a restore from a scratch copy', `cp @SCRATCH@/a.ts server/a.ts`],
    ['an absolute restore', `cp /tmp/x.ts @ROOT@/server/a.ts`],
    ['git checkout -- path', 'git checkout -- server/a.ts'],
    ['git checkout rev -- path', 'git checkout HEAD~1 -- server/a.ts'],
    ['git restore', 'git restore server/a.ts'],
    ['git stash', 'git stash'],
    ['git stash pop', 'git stash pop'],
    ['git -C main stash, from elsewhere', `cd /tmp && git -C @ROOT@ stash push`],
    ['git apply', 'git apply -R /tmp/x.patch'],
    ['patch', 'patch -p1 < /tmp/x.patch'],
    // Cody, 18:15: break with sed -i and run the test in one command.
    [
      'sed -i on a tracked file, then a gate',
      "sed -i '574s/x/y/' server/a.ts && pnpm exec vitest run server/__tests__/a.test.ts"
    ],
    // Hunter's and Cody's shape: an inline python rewrite, then the test.
    [
      'an inline python rewrite, then a gate',
      "python3 - <<'EOF'\np='server/a.ts'\nopen(p,'w').write('')\nEOF\npnpm test:unit:server"
    ],
    [
      'an inline node rewrite, then a gate',
      "node -e \"require('fs').writeFileSync('server/a.ts','')\"; pnpm typecheck"
    ]
  ])('refuses %s', (_name, command) => {
    const r = bash(command);
    expect(r.status, r.stderr).toBe(BLOCKED);
    expect(r.stderr).toMatch(/\.claude\/worktrees\/<callsign>-<topic>/);
  });

  it.each([
    ['reading', 'cat server/a.ts; git status --short; git diff'],
    ['a gate', 'pnpm exec vitest run server/__tests__/a.test.ts > /tmp/x.log 2>&1'],
    ['a backup in the scratchpad', `cp server/a.ts @SCRATCH@/a.ts.orig`],
    ['a sed -i edit without a gate', "sed -i 's/1/2/' server/a.ts"],
    [
      'an inline python edit without a gate',
      "python3 - <<'EOF'\nopen('server/a.ts','w').write('')\nEOF"
    ],
    ['a gate, then reading', 'pnpm typecheck; sed -n 1,5p server/a.ts'],
    ['a new untracked file', 'cp server/a.ts server/b.ts'],
    ['overwriting an untracked file', `cp @SCRATCH@/x server/untracked.ts`],
    [
      'copying in a finished file from a worktree',
      'cp .claude/worktrees/lane-x/server/a.ts server/a.ts'
    ],
    ['appending a log line', 'echo done >> server/a.ts'],
    ['git stash list', 'git stash list'],
    ['git restore --staged', 'git restore --staged server/a.ts'],
    ['git apply --check', 'git apply --check /tmp/x.patch'],
    ['a dry-run patch', 'patch --dry-run -p1 < /tmp/x.patch'],
    ['a file descriptor redirect', 'pnpm typecheck 2>&1 >/dev/null'],
    ['a quoted .orig in an argument', "grep -n 'M.orig.tmp' server/a.ts"],
    ['making a worktree', 'git worktree add --detach .claude/worktrees/lane-y HEAD']
  ])('allows %s', (_name, command) => {
    const r = bash(command);
    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses a backup-named Write and allows an ordinary one', () => {
    expect(write(join(root, 'server/a.ts.orig')).status).toBe(BLOCKED);
    expect(write(join(root, 'M.orig.tmp')).status).toBe(BLOCKED);
    expect(write(join(root, 'server/b.ts')).status).toBe(0);
    expect(write(join(scratch, 'a.ts.bak')).status).toBe(0);
  });
});

describe('a lane in its own worktree', () => {
  it.each([
    ['a backup', 'cp server/a.ts server/a.ts.orig'],
    ['a restore', 'git show HEAD:server/a.ts > server/a.ts'],
    ['a break and a gate', "sed -i 's/1/2/' server/a.ts && pnpm exec vitest run"],
    ['git stash', 'git stash'],
    ['a copy from the main checkout', 'cp ../../../server/a.ts server/a.ts']
  ])('allows %s', (_name, command) => {
    const r = bash(command, 'subagent', wt);
    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses a write that climbs back into the main checkout', () => {
    expect(bash('cp server/a.ts ../../../M.orig.tmp', 'subagent', wt).status).toBe(BLOCKED);
    expect(write(join(wt, 'a.orig'), 'subagent').status).toBe(0);
  });
});

describe('fails closed, never silent', () => {
  it('refuses input it cannot parse', () => {
    const r = run('not json');
    expect(r.status).toBe(BLOCKED);
    expect(r.stderr).toMatch(/could not parse/);
  });

  it('refuses a lane when CLAUDE_PROJECT_DIR is unset', () => {
    const r = run(
      JSON.stringify({ agent_type: 'ci', tool_name: 'Bash', tool_input: { command: 'ls' } }),
      HERMETIC
    );
    expect(r.status).toBe(BLOCKED);
    expect(r.stderr).toMatch(/CLAUDE_PROJECT_DIR/);
  });

  it('refuses when node is not on PATH', () => {
    const r = run('{}', { ...HERMETIC, PATH: '/nonexistent', CLAUDE_PROJECT_DIR: root });
    expect(r.status).toBe(BLOCKED);
    expect(r.stderr).toMatch(/node is not on PATH/);
  });

  it('refuses when the judge is missing beside the wrapper', () => {
    const lone = mkdtempSync(join(tmpdir(), 'lane-guard-lone-'));
    try {
      copyFileSync(HOOK, join(lone, 'lane-checkout-guard.sh'));
      const r = run(
        '{}',
        { ...HERMETIC, CLAUDE_PROJECT_DIR: root },
        join(lone, 'lane-checkout-guard.sh')
      );
      expect(r.status).toBe(BLOCKED);
      expect(r.stderr).toMatch(/exited 1 instead of judging/);
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });
});
