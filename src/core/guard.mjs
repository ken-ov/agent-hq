// The fence policy for agent sessions: a pure function, so it is tested without Claude Code.
// hooks/guard.mjs feeds it every tool call of a session started by the dispatcher (HQ_AGENT set).
// An agent may not loosen its own fence or edit the ruler it is graded with: those paths are "protected".
// This is a guard rail, not a security boundary: a session with a shell can still build an evasion. Pair it with review.
import { isAbsolute, relative, resolve } from 'node:path';

export const DEFAULT_PROTECTED = ['hq.config.json', '.env', '.env.*', 'hooks/**', 'src/**', 'bin/**', 'playbook/expectations.md', 'playbook/roles.md', 'playbook/rules/**'];

export const DEFAULT_DENY = [
  { pattern: 'git\\s+push\\s+.*(--force\\b|-f\\b|--force-with-lease)', why: 'force push rewrites shared history' },
  { pattern: 'git\\s+reset\\s+--hard', why: 'discards work; use a new commit or ask the owner' },
  { pattern: 'git\\s+clean\\s+-\\w*f', why: 'deletes untracked files' },
  { pattern: '\\brm\\s+-\\w*r\\w*f?\\s+(/|~|\\$HOME)(\\s|$)', why: 'recursive delete of a root or home directory' },
  { pattern: '\\bgh\\s+pr\\s+merge\\b', why: 'merging is the owner\'s or a reviewer\'s call; set agent.allowMerge to permit it' , unless: 'allowMerge' },
  { pattern: '(curl|wget)[^|]*\\|\\s*(ba|z)?sh', why: 'piping a download into a shell' },
  { pattern: 'chat\\.postMessage|hooks\\.slack\\.com|api\\.telegram\\.org/bot', why: 'post through `hq post` / `hq reply`, which carry the gates' },
];

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** Glob -> RegExp: `**` any depth, `*` one segment, `?` one char. */
export function globToRe(glob) {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
  return new RegExp(`^${re}$`);
}
const matches = (globs, rel) => globs.some((g) => globToRe(g).test(rel));

/**
 * decide(cfg, agentId, toolName, toolInput, home) -> { allow: true } | { allow: false, reason }
 */
export function decide(cfg, agentId, tool, input = {}, home = process.cwd()) {
  const agent = cfg.agents?.find((a) => a.id === agentId);
  if (!agent) return { allow: false, reason: `unknown agent "${agentId}" (not in hq.config.json): refusing every tool call` };
  const protectedGlobs = [...DEFAULT_PROTECTED, ...(cfg.guard?.protected ?? [])];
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

  if (tool === 'Bash') {
    const cmd = String(input.command ?? '');
    for (const rule of [...DEFAULT_DENY, ...(cfg.guard?.deny ?? []), ...(agent.deny ?? [])]) {
      const r = typeof rule === 'string' ? { pattern: rule, why: 'denied by config' } : rule;
      if (r.unless && agent[r.unless]) continue;
      if (new RegExp(r.pattern, 'i').test(cmd)) return { allow: false, reason: `refused: ${r.why} (${r.pattern})` };
    }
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
