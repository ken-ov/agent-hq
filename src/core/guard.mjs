#!/usr/bin/env node
// The guard: the fence policy for agent sessions, and the Claude Code PreToolUse hook that applies it (one file).
//   - `decide()` is a pure function, so the policy is tested without Claude Code.
//   - Run as a script (`node src/core/guard.mjs`), it is the hook: the claude-code runner passes it with --settings on every
//     session start, and `hq init` writes it into .claude/settings.json. It reads the tool call on stdin.
// The hook acts only in sessions the dispatcher started (HQ_AGENT in the env, which the agent cannot change); every other
// session passes untouched. Blocking = exit 2 with the reason on stderr, which Claude reads and follows.
// Fail closed: inside an agent session, any error blocks the call (a crash exiting 1 would let it through).
// An agent may not loosen its own fence or edit the ruler it is graded with: those paths are "protected".
// This is a guard rail, not a security boundary: a session with a shell can still build an evasion. Pair it with review.
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prodWriteRefusal } from './prod-write.mjs';
import { releaseMergeRefusal } from './release-pr.mjs';
import { doneMoveKey, doneRefusal } from './done-gate.mjs';

export const DEFAULT_PROTECTED = ['hq.config.json', '.env', '.env.*', 'src/**', 'bin/**', 'playbook/expectations.md', 'playbook/roles.md', 'playbook/rules/**', 'playbook/judge.md', 'workspace/state/hq.db*'];

export const DEFAULT_DENY = [
  { pattern: 'git\\s+push\\s+.*(--force\\b|-f\\b|--force-with-lease)', why: 'force push rewrites shared history' },
  { pattern: 'git\\s+reset\\s+--hard', why: 'discards work; use a new commit or ask the owner' },
  { pattern: 'git\\s+clean\\s+-\\w*f', why: 'deletes untracked files' },
  { pattern: '\\brm\\s+-\\w*r\\w*f?\\s+(/|~|\\$HOME)(\\s|$)', why: 'recursive delete of a root or home directory' },
  { pattern: '\\bgh\\s+pr\\s+merge\\b', why: 'merging is the owner\'s or a reviewer\'s call; set agent.allowMerge to permit it ("release": release-please PRs only)' , unless: 'allowMerge' },
  { pattern: '(curl|wget)[^|]*\\|\\s*(ba|z)?sh', why: 'piping a download into a shell' },
  { pattern: 'chat\\.(postMessage|update|delete)\\b|hooks\\.slack\\.com|api\\.telegram\\.org/bot', why: 'post through `hq post` / `hq reply` and correct with `hq edit`, which carry the gates' },
  // `hq edit` trusts the record of who sent a message (gates.mjs) and the session's identity: neither is the agent's to write.
  { pattern: '\\b(insert|replace|update|delete|drop|alter)\\b[\\s\\S]*\\bposted_messages\\b', why: 'the record of sent messages is written by the gates only' },
  { pattern: '(\\bHQ_(AGENT|DB|HOME)=|\\bunset\\s+HQ_AGENT\\b|-u\\s*HQ_AGENT\\b)[\\s\\S]*\\bhq(\\.mjs)?["\']?\\s+edit\\b', why: '`hq edit` runs as the session it is called from' },
];

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** Tracker comment tools (Linear, GitHub, Jira MCPs) and the release agent's one allowed comment. */
export const COMMENT_TOOL = /^mcp__.*(?:create_?comment|save_?comment|add_?comment|update_?comment|comment_?create|issue_comment)/i;
export const QA_HANDOFF = /^Live on prod in \S+[^\n]*Ready for QA\b/;

/** Glob -> RegExp: `**` any depth, `*` one segment, `?` one char. */
export function globToRe(glob) {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
  return new RegExp(`^${re}$`);
}
const matches = (globs, rel) => globs.some((g) => globToRe(g).test(rel));

/**
 * decide(cfg, agentId, toolName, toolInput, home, opts) -> { allow: true } | { allow: false, reason }
 * opts.releaseCheck(command) -> reason | null: reads the PR an `allowMerge: "release"` agent merges (gh by default; tests inject it).
 */
export function decide(cfg, agentId, tool, input = {}, home = process.cwd(), opts = {}) {
  const agent = cfg.agents?.find((a) => a.id === agentId);
  if (!agent) return { allow: false, reason: `unknown agent "${agentId}" (not in hq.config.json): refusing every tool call` };
  // No agent rewrites its own procedure or any reviewer's: an improver may change how others work, never how it is judged.
  const reviewers = (cfg.agents ?? []).filter((a) => a.kind === 'reviewer').map((a) => `playbook/agents/${a.id}.md`);
  const protectedGlobs = [...DEFAULT_PROTECTED, ...(cfg.guard?.protected ?? []), ...(agent.protected ?? []), `playbook/agents/${agent.id}.md`, ...reviewers];
  const writable = [...(cfg.guard?.writable ?? ['workspace/**']), ...(agent.writable ?? [])];

  if (WRITE_TOOLS.has(tool)) {
    const target = input.file_path ?? input.notebook_path;
    if (!target) return { allow: false, reason: `${tool} without a path` };
    const abs = isAbsolute(target) ? target : resolve(home, target);
    const rel = relative(home, abs);
    const inside = !rel.startsWith('..') && !isAbsolute(rel);
    if (inside && matches(protectedGlobs, rel)) return { allow: false, reason: `${rel} is protected: propose the change to the owner instead (a pull request or a note in workspace/proposals/)` };
    if (!(inside ? matches(writable, rel) : matches(writable, abs))) return { allow: false, reason: `${agentId} may not write ${inside ? rel : abs}; writable: ${writable.join(', ')}` };
    return { allow: true };
  }

  // A release agent never comments on a task on its own (cutoff, missing PR, BE-first, findings go to the report); the one comment it
  // keeps is the QA handoff on a shipped task. Tracker MCP comment tools and a raw commentCreate in the shell both count.
  if (agent.stage === 'release') {
    const body = String(input.body ?? '');
    if (COMMENT_TOOL.test(tool) && !QA_HANDOFF.test(body.trim())) return { allow: false, reason: `refused: ${agent.id} never comments on a task; put it in the report (only a "Live on prod in <release> … Ready for QA" handoff is allowed)` };
    if (tool === 'Bash' && /\bcomment(?:Create|Update)\b/.test(String(input.command ?? '')) && !/Live on prod in \S+[^\n]*Ready for QA\b/.test(String(input.command ?? ''))) return { allow: false, reason: `refused: ${agent.id} never comments on a task; put it in the report` };
  }

  // Done = live on prod (playbook/rules/workflow.md): a tracker move to Done waits until the ticket's code is on prod (done-gate.mjs).
  if (cfg.doneGate) {
    const key = doneMoveKey(cfg.doneGate, tool, input);
    if (key === '') return { allow: false, reason: 'refused: a move to Done must name the ticket key so the Done gate can check its code is on prod' };
    if (key) { const why = (opts.doneCheck ?? ((k) => doneRefusal(cfg.doneGate, k)))(key); if (why) return { allow: false, reason: `refused: ${why}` }; }
  }

  if (tool === 'Bash') {
    const cmd = String(input.command ?? '');
    for (const rule of [...DEFAULT_DENY, ...(cfg.guard?.deny ?? []), ...(agent.deny ?? [])]) {
      const r = typeof rule === 'string' ? { pattern: rule, why: 'denied by config' } : rule;
      if (r.unless && agent[r.unless] === true) continue;
      // allowMerge "release": the agent lands release-please PRs itself (version files only, CI green), never other merges.
      if (r.unless === 'allowMerge' && agent.allowMerge === 'release' && new RegExp(r.pattern, 'i').test(cmd)) {
        const why = (opts.releaseCheck ?? releaseMergeRefusal)(cmd);
        if (why) return { allow: false, reason: `refused: ${agent.id} merges only release-please PRs: ${why}` };
        continue;
      }
      if (new RegExp(r.pattern, 'i').test(cmd)) return { allow: false, reason: `refused: ${r.why} (${r.pattern})` };
    }
    // On production a check is navigate + GET only: no write call to a guard.prodHosts host unless the agent has allowProdWrite.
    if (cfg.guard?.prodHosts && !agent.allowProdWrite) { const why = prodWriteRefusal(cmd, cfg.guard.prodHosts); if (why) return { allow: false, reason: `refused: ${why}` }; }
    // A shell write into a protected path (> file, tee file, sed -i file, mv/cp/rm/truncate file).
    for (const target of shellWriteTargets(cmd)) {
      const abs = isAbsolute(target) ? target : resolve(home, target.replace(/^~\//, `${process.env.HOME}/`));
      const rel = relative(home, abs);
      if (!rel.startsWith('..') && matches(protectedGlobs, rel)) return { allow: false, reason: `refused: the command writes protected path ${rel}` };
    }
  }
  return { allow: true };
}

/** Paths a shell command writes to, by the common forms. Heuristic on purpose: it catches the plain ways, not every way. */
export function shellWriteTargets(cmd) {
  const out = [];
  for (const segment of cmd.split(/&&|\|\||;|\n/)) {
    for (const m of segment.matchAll(/(?:^|[^0-9&])>>?\s*([^\s|;&]+)/g)) if (!m[1].startsWith('/dev/')) out.push(m[1]);
    const words = segment.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
    words.forEach((w, i) => {
      if (w === 'tee') out.push(...words.slice(i + 1).filter((x) => !x.startsWith('-')));
      if (['rm', 'mv', 'cp', 'truncate', 'unlink'].includes(w)) out.push(...words.slice(i + 1).filter((x) => !x.startsWith('-')));
      if (w === 'sed' && words.slice(i + 1).some((x) => /^-i/.test(x))) out.push(words.at(-1));
    });
  }
  return out.filter((t) => t && !/^[|>&]/.test(t));
}

/** The hook: one tool call on stdin -> exit 0 (allow) or exit 2 with the reason (block). */
async function hook() {
  const agent = process.env.HQ_AGENT;
  if (!agent) process.exit(0);
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const { loadConfig, HOME } = await import('./config.mjs');
    const verdict = decide(loadConfig(), agent, event.tool_name, event.tool_input ?? {}, HOME);
    if (!verdict.allow) {
      process.stderr.write(`agent-hq guard (${agent}): ${verdict.reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  } catch (e) {
    process.stderr.write(`agent-hq guard (${agent}): failed closed: ${e.message}\n`);
    process.exit(2);
  }
}

export const GUARD_FILE = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === GUARD_FILE) await hook();
