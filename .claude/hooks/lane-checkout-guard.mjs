// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PreToolUse judge for Bash and Write, run by lane-checkout-guard.sh: stops a lane (any spawned
 * agent) doing a red proof in the shared main checkout.
 *
 * On 2026-12-21 three lanes broke a file there on purpose -- a line swapped, a check removed, a
 * `cp` backup such as `M.orig.tmp` left in the repo root -- ran a test, and put it back, while
 * sibling lanes ran suites over the same tree and read the break as their own failure.
 * `lane-protocol` already said not to; this makes it mechanical.
 *
 * WHO. The hook input names the agent. Logged from the real harness (2.1.353) on 2026-12-21: the
 * main session sends `agent_type: "lead"` (from `.claude/settings.json`) and no `agent_id`; a
 * teammate sends its own `agent_type` (`ci`) and no `agent_id`; a subagent sends both. So a lane is
 * anything with an `agent_id`, or an `agent_type` other than `lead`. No `agent_type` at all is the
 * main session with the `agent` setting removed, and passes: the lead is never judged.
 *
 * WHERE. The main checkout is `$CLAUDE_PROJECT_DIR` minus `.claude/worktrees/`. A lane's own
 * worktree, the scratchpad and anything else outside are never judged. Paths are resolved through
 * the command's own `cd`, `git -C` and `NAME=literal` assignments, so `cd "$W" && cp x
 * ../../../M.orig.tmp` lands where it really lands. A path it cannot resolve counts only where
 * refusing is the safe reading, and the message says to spell it literally.
 *
 * WHAT. Four shapes, each a half of a red proof that ordinary lane work does not need in the shared
 * tree (a lane edits its files with Edit, and the lead owns git):
 *
 *   1. a backup-named file (`*.orig*`, `*.bak*`, `*.backup`, `*.old`, `*.save`, `*~`) created in
 *      the main checkout by cp, mv, install, ln, rsync, tee, a redirect, or Write;
 *   2. a tracked file in the main checkout overwritten whole from a copy -- cp/mv/install/rsync
 *      onto it, a `>` redirect or tee onto it (`git show HEAD:f > f`) -- unless every source is
 *      under `.claude/worktrees/`, which is a lane copying in its finished work;
 *   3. git rewriting the main checkout's files from history: `checkout ... -- <path>`, `restore`
 *      (bar `--staged` alone), `stash` (bar list/show), `apply` (bar --check/--stat), and `patch`;
 *   4. one command that both rewrites a tracked file there in place (`sed -i`, `perl -i`, or an
 *      inline python/node/perl/ruby script that opens a file for writing) and runs a gate.
 *
 * It cannot see a break made with the Edit tool, the gate run as a separate call, and the restore
 * made with Edit again -- each call is ordinary on its own. See the test file for which incident
 * each shape catches.
 *
 * Exit 0 allows; exit 2 with a reason on stderr refuses. Any throw is caught by the wrapper's exit
 * code check and refuses too: this judge fails closed for a lane.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

const BACKUP_NAME = /\.(orig|bak|backup|old|save|sav)(\.|$)|~$/i;
const WRITE_IN_SCRIPT =
  /open\([^)]*['"][wa]b?\+?['"]|\.write_text\(|\.write_bytes\(|writeFileSync\(|writeFile\(|>\s*\$[A-Za-z_]|open\(\s*my\s*\$\w+\s*,\s*['"]>/;
const GATE_WORD = /^(vitest|playwright|tsc|svelte-check|oxlint|eslint|knip|prettier)$/;
const GATE_SCRIPT = /^(test|verify|typecheck|check|lint|build|deadcode)(:|$)/;
const GIT_REPO_LOCATORS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX'
];

class Refusal extends Error {}

/**
 * Splits a command into simple commands. Each is `{ words, redirects, heredocs }`; a word keeps its
 * quotes removed and `$...` left as text for expandWord. Operators ; & | && || ( ) and newlines end
 * a command; heredoc bodies are kept as data on the command that opened them.
 */
export function parse(cmd) {
  const commands = [];
  let cur = { words: [], redirects: [], heredocs: [] };
  let word = null;
  let pendingRedirect = null;
  const pendingHeredocs = [];
  let i = 0;
  const n = cmd.length;

  const endWord = () => {
    if (word === null) return;
    if (pendingRedirect) {
      if (pendingRedirect.heredoc) {
        pendingHeredocs.push({ delim: word, strip: pendingRedirect.strip, cmd: cur });
      } else {
        cur.redirects.push({ op: pendingRedirect.op, target: word });
      }
      pendingRedirect = null;
    } else {
      cur.words.push(word);
    }
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (cur.words.length || cur.redirects.length || cur.heredocs.length) commands.push(cur);
    cur = { words: [], redirects: [], heredocs: [] };
  };
  const readHeredocBodies = () => {
    // i is just past a newline: each pending heredoc takes lines up to its delimiter.
    while (pendingHeredocs.length) {
      const h = pendingHeredocs.shift();
      const lines = [];
      for (;;) {
        if (i >= n) break;
        let j = cmd.indexOf('\n', i);
        if (j === -1) j = n;
        const line = cmd.slice(i, j);
        i = j + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        lines.push(line);
      }
      h.cmd.heredocs.push(lines.join('\n'));
    }
  };
  const balanced = (open, close) => {
    // i is at `open`; returns the text through the matching `close`.
    let depth = 0;
    const start = i;
    for (; i < n; i++) {
      const c = cmd[i];
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === "'" && open === '(') {
        const k = cmd.indexOf("'", i + 1);
        i = k === -1 ? n : k;
        continue;
      }
      if (c === open) depth++;
      else if (c === close && --depth === 0) {
        i++;
        return cmd.slice(start, i);
      }
    }
    return cmd.slice(start);
  };

  while (i < n) {
    const c = cmd[i];
    if (c === '\n') {
      endCommand();
      i++;
      readHeredocBodies();
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      i++;
      continue;
    }
    if (c === '#' && word === null) {
      while (i < n && cmd[i] !== '\n') i++;
      continue;
    }
    if (c === "'") {
      const k = cmd.indexOf("'", i + 1);
      word = (word ?? '') + cmd.slice(i + 1, k === -1 ? n : k);
      i = k === -1 ? n : k + 1;
      continue;
    }
    if (c === '"') {
      let s = '';
      i++;
      while (i < n && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < n && '"\\$`'.includes(cmd[i + 1])) {
          s += cmd[i + 1];
          i += 2;
        } else if (cmd[i] === '$' && cmd[i + 1] === '(') {
          i++;
          s += '$' + balanced('(', ')');
        } else {
          s += cmd[i++];
        }
      }
      i++;
      word = (word ?? '') + s;
      continue;
    }
    if (c === '\\') {
      if (cmd[i + 1] === '\n') {
        i += 2;
        continue;
      }
      word = (word ?? '') + (cmd[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      i++;
      word = (word ?? '') + '$' + balanced('(', ')');
      continue;
    }
    if (c === '`') {
      const k = cmd.indexOf('`', i + 1);
      word = (word ?? '') + cmd.slice(i, k === -1 ? n : k + 1);
      i = k === -1 ? n : k + 1;
      continue;
    }
    if (c === ';' || c === '(' || c === ')') {
      endCommand();
      i++;
      continue;
    }
    if (c === '|' || c === '&') {
      if (c === '&' && cmd[i + 1] === '>') {
        endWord();
        const append = cmd[i + 2] === '>';
        pendingRedirect = { op: append ? '>>' : '>' };
        i += append ? 3 : 2;
        continue;
      }
      endCommand();
      i += cmd[i + 1] === c || (c === '|' && cmd[i + 1] === '&') ? 2 : 1;
      continue;
    }
    if (c === '>' || c === '<') {
      // An fd number glued in front (2>) belongs to the redirect, not to a word.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] === '<') {
        i += 3;
        pendingRedirect = { op: '<' };
        continue;
      }
      if (c === '<' && cmd[i + 1] === '<') {
        const strip = cmd[i + 2] === '-';
        i += strip ? 3 : 2;
        pendingRedirect = { heredoc: true, strip };
        continue;
      }
      if (c === '>' && cmd[i + 1] === '&') {
        // >&2: a descriptor, not a file.
        i += 2;
        while (i < n && /[\d-]/.test(cmd[i])) i++;
        continue;
      }
      let op = c;
      i++;
      if (c === '>' && (cmd[i] === '>' || cmd[i] === '|')) {
        op = cmd[i] === '>' ? '>>' : '>';
        i++;
      }
      pendingRedirect = { op };
      continue;
    }
    word = (word ?? '') + c;
    i++;
  }
  endCommand();
  return commands;
}

/** Expands $NAME, ${NAME} and a leading ~ from vars; returns null when something stays unknown. */
function expandWord(w, vars) {
  let out = w.replace(/^~(?=\/|$)/, vars.HOME ?? '~');
  out = out.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_m, a, b) => {
    const v = vars[a ?? b];
    return v === undefined ? '\u0000' : v;
  });
  if (out.includes('\u0000') || out.includes('$(') || out.includes('`') || out.startsWith('~')) {
    return null;
  }
  return out;
}

export function judge(payload, env = process.env) {
  const agentType = typeof payload.agent_type === 'string' ? payload.agent_type : '';
  const isLane = Boolean(payload.agent_id) || (agentType !== '' && agentType !== 'lead');
  if (!isLane) return null;

  const projectDir = env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error('CLAUDE_PROJECT_DIR is not set');
  const root = realpathSync(projectDir);
  const worktrees = join(root, '.claude', 'worktrees') + sep;
  const realish = (p) => {
    // Resolve symlinks on the longest prefix that exists, so /tmp-style links do not hide a path.
    let head = p;
    const tail = [];
    while (!existsSync(head) && dirname(head) !== head) {
      tail.unshift(basename(head));
      head = dirname(head);
    }
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      return p;
    }
  };
  const where = (abs) => {
    if (abs === null) return 'unknown';
    const p = realish(abs);
    if (p.startsWith(worktrees)) return 'worktree';
    if (p === root || p.startsWith(root + sep)) return 'main';
    return 'outside';
  };
  const gitEnv = { ...env };
  for (const k of GIT_REPO_LOCATORS) delete gitEnv[k];
  const isTracked = (abs) => {
    const rel = realish(abs).slice(root.length + 1);
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', rel], {
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return out.length > 0;
  };

  const refuse = (what) => {
    throw new Refusal(what);
  };

  if (payload.tool_name === 'Write') {
    const fp = payload.tool_input?.file_path;
    if (typeof fp === 'string' && BACKUP_NAME.test(basename(fp)) && where(resolve(fp)) === 'main') {
      refuse(`a backup-named file in the shared main checkout: ${fp}`);
    }
    return null;
  }
  if (payload.tool_name !== 'Bash') return null;

  const cmd = String(payload.tool_input?.command ?? '');
  const startCwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null;
  const vars = { HOME: env.HOME, PWD: startCwd ?? undefined };
  let cwd = startCwd;
  const pathOf = (w, base = cwd) => {
    const e = expandWord(w, vars);
    if (e === null) return null;
    if (e.startsWith('/')) return resolve(e);
    return base === null ? null : resolve(base, e);
  };

  let ranGate = false;
  let inPlace = null;

  for (const { words, redirects, heredocs } of parse(cmd)) {
    // Leading assignments: alone they set variables for the rest of the command.
    let k = 0;
    while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k])) k++;
    if (k === words.length) {
      for (const a of words) {
        const eq = a.indexOf('=');
        const v = expandWord(a.slice(eq + 1), vars);
        vars[a.slice(0, eq)] = v === null ? undefined : v;
      }
    }
    let argv = words.slice(k);
    while (['sudo', 'env', 'command', 'exec', 'time', 'nice', 'noglob'].includes(argv[0])) {
      argv = argv.slice(1);
    }
    const prog = basename(argv[0] ?? '');
    const args = argv.slice(1);
    const operands = args.filter((a) => !a.startsWith('-'));

    // 1 and 2 through redirects and tee: whole-file writes.
    const targets = redirects.filter((r) => r.op !== '<').map((r) => ({ ...r }));
    if (prog === 'tee')
      targets.push(...operands.map((t) => ({ op: args.includes('-a') ? '>>' : '>', target: t })));
    for (const { op, target } of targets) {
      if (target.startsWith('/dev/')) continue;
      const abs = pathOf(target);
      const place = where(abs);
      if (BACKUP_NAME.test(basename(target)) && (place === 'main' || place === 'unknown')) {
        refuse(`a backup-named file written into the shared main checkout: ${target}`);
      }
      if (op === '>' && place === 'main' && isTracked(abs)) {
        refuse(
          `a tracked file in the shared main checkout overwritten whole by a redirect: ${target}`
        );
      }
    }

    if (prog === 'cd' || prog === 'pushd') {
      const dest = operands[0];
      cwd = dest === undefined ? (env.HOME ?? null) : dest === '-' ? null : pathOf(dest);
      continue;
    }

    if (['cp', 'mv', 'install', 'ln', 'rsync'].includes(prog) && operands.length >= 2) {
      const tIdx = args.findIndex((a) => a === '-t' || a === '--target-directory');
      const tGlued = args.find((a) => a.startsWith('--target-directory='));
      let dest;
      let sources;
      if (tIdx !== -1 || tGlued) {
        dest = tGlued ? tGlued.split('=')[1] : args[tIdx + 1];
        sources = operands.filter((o) => o !== dest);
      } else {
        dest = operands[operands.length - 1];
        sources = operands.slice(0, -1);
      }
      const destAbs = pathOf(dest);
      const destIsDir =
        destAbs !== null &&
        (dest.endsWith('/') || (existsSync(destAbs) && statSync(destAbs).isDirectory()));
      const landed = sources.map((s) => ({
        name: destIsDir ? basename(s) : basename(dest),
        abs: destAbs === null ? null : destIsDir ? join(destAbs, basename(s)) : destAbs
      }));
      for (const { name, abs } of landed) {
        const place = where(abs);
        if (BACKUP_NAME.test(name) && (place === 'main' || place === 'unknown')) {
          refuse(`a backup-named file created in the shared main checkout: ${name}`);
        }
        if (prog !== 'ln' && place === 'main' && isTracked(abs)) {
          const fromWorktrees = sources.every((s) => where(pathOf(s)) === 'worktree');
          if (!fromWorktrees) {
            refuse(`a tracked file in the shared main checkout overwritten from a copy: ${dest}`);
          }
        }
      }
      continue;
    }

    if (prog === 'git') {
      let gitCwd = cwd;
      let a = 0;
      while (a < args.length && args[a].startsWith('-')) {
        if (args[a] === '-C') {
          gitCwd = pathOf(args[a + 1], gitCwd);
          a += 2;
        } else if (['-c', '--git-dir', '--work-tree'].includes(args[a])) {
          a += 2;
        } else {
          a++;
        }
      }
      const sub = args[a];
      const rest = args.slice(a + 1);
      let rewrites = false;
      if (sub === 'checkout') rewrites = rest.includes('--');
      else if (sub === 'restore') {
        const staged = rest.some((r) => r === '--staged' || r === '-S');
        const worktree = rest.some((r) => r === '--worktree' || r === '-W');
        rewrites = !staged || worktree;
      } else if (sub === 'stash') rewrites = !['list', 'show'].includes(rest[0]);
      else if (sub === 'apply')
        rewrites = !rest.some((r) =>
          ['--check', '--stat', '--numstat', '--summary', '--cached'].includes(r)
        );
      if (rewrites) {
        const place = where(gitCwd);
        if (place === 'main' || place === 'unknown') {
          refuse(`git ${sub} rewrites files in the shared main checkout from history`);
        }
      }
      continue;
    }

    if (prog === 'patch' && !args.some((r) => r === '--dry-run' || r === '-C')) {
      const place = where(cwd);
      if (place === 'main' || place === 'unknown')
        refuse('patch rewrites files in the shared main checkout');
      continue;
    }

    // 4: in-place rewrites, remembered until we know whether the same command runs a gate.
    if (
      (prog === 'sed' && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) ||
      (prog === 'perl' && args.some((a) => /^-[a-zA-Z]*i/.test(a)))
    ) {
      const files = operands.slice(
        prog === 'sed' && !args.some((a) => a === '-e' || a === '-f') ? 1 : 0
      );
      for (const f of files) {
        const abs = pathOf(f);
        if (where(abs) === 'main' && isTracked(abs)) inPlace ??= f;
      }
    }
    if (/^(python3?|node|perl|ruby)$/.test(prog)) {
      const inline = [
        ...heredocs,
        ...args.filter((_a, idx) => idx > 0 && /^-[ce]$/.test(args[idx - 1]))
      ];
      if (inline.some((code) => WRITE_IN_SCRIPT.test(code))) {
        const place = where(cwd);
        if (place === 'main' || place === 'unknown') inPlace ??= `an inline ${prog} script`;
      }
    }

    // Gates: a checker run directly, through pnpm exec/dlx, or a pnpm/npm/yarn script.
    if (argv.some((w) => GATE_WORD.test(basename(w)))) ranGate = true;
    if (/^(pnpm|npm|yarn)$/.test(prog)) {
      const script = operands.filter((o) => !['run', 'exec', 'dlx', 'run-script'].includes(o));
      if (script.some((s) => GATE_SCRIPT.test(s))) ranGate = true;
    }
    if (
      prog === 'node' &&
      operands.some((o) => /(^|\/)scripts\/(verify|test-[\w-]+|check-[\w-]+)\.js$/.test(o))
    ) {
      ranGate = true;
    }
  }

  if (inPlace !== null && ranGate) {
    refuse(
      `one command rewrites a tracked file in the shared main checkout (${inPlace}) and runs a gate over it`
    );
  }
  return null;
}

export function main() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('blocked: the lane checkout guard could not parse its input as JSON.\n');
    process.stderr.write(
      'it fails closed on purpose -- a check that cannot read its input must refuse.\n'
    );
    return 2;
  }
  try {
    judge(payload ?? {});
    return 0;
  } catch (error) {
    if (error instanceof Refusal) {
      process.stderr.write(`blocked: ${error.message}.\n`);
      process.stderr.write(
        'that is the shape of a red proof, and the main checkout is shared: sibling lanes build and test it while your break is live.\n' +
          'do it in your own worktree instead, per lane-protocol "Prove a check fires": git worktree add --detach .claude/worktrees/<callsign>-<topic> HEAD, ' +
          'pnpm install --frozen-lockfile --offline there, copy in the files you need, break and restore with the Edit tool, then remove the worktree.\n' +
          'if this is not a red proof, edit with the Edit tool, keep backups in your scratchpad, and leave git to the lead. ' +
          'a path the guard could not resolve counts as the main checkout: spell it literally.\n'
      );
      return 2;
    }
    process.stderr.write(`blocked: the lane checkout guard failed: ${error?.stack ?? error}\n`);
    process.stderr.write(
      'it fails closed for a lane on purpose -- fix .claude/hooks/lane-checkout-guard.mjs.\n'
    );
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main();
}
