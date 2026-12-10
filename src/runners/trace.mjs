// What a session actually did, as the judge and the Effectiveness view need it. A runner fills one trace while its session runs;
// the dispatcher stores it on the job (jobs.trace). The trace is evidence the agent does not write: its own run report is a claim.
//
//   trace = { sessionId, model, tools: { name: n }, work: [command lines], files: [paths], last: 'its last words',
//             tokens: { input, cacheWrite, cacheRead, output, weighted }, costUsd, turns }
//
// `weighted` = one number to compare sessions on the same model: input-token equivalents (cache write 1.25x, cache read 0.1x,
// output 5x). It is not a price.
import { homedir } from 'node:os';

/** A command that changes something outside the session's own head: git, GitHub, the hq gates and ledgers, a publish, a deploy. */
export const WORK = /\bgit\s+(-C\s+\S+\s+)?(commit|push|merge|cherry-pick|revert|tag)\b|\bgh\s+(pr|issue|release|run|workflow)\s+(create|merge|comment|review|edit|close|ready|rerun|run)\b|\bhq(\.mjs)?\s+(reply|post|done|dismiss|log|lesson|redo|claim)\b|\b(npm|pnpm|yarn)\s+(publish|run\s+deploy)\b|\bkubectl\s+(apply|delete|rollout)\b|\bterraform\s+apply\b|\bcurl\s.*-X\s*(POST|PUT|PATCH|DELETE)\b/;
const WORK_MCP = /(create|update|add|delete|remove|send|reply|post|assign|archive|complete|merge)/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// A shell command that writes a file is an edit too: a session that wrote its notes with a heredoc was judged "no-op: no matching
// edit". Scratch targets (/tmp, /dev/*, fd dups) are not, nor is a `>` inside a heredoc body.
const SCRATCH = /^(\/dev\/|\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\$TMPDIR|\$\{TMPDIR|&)/;
const pathLike = (p) => /\//.test(p) || /\.\w{1,8}$/.test(p);
/** Pure: the files a shell command writes (redirects, tee, cp/mv targets, a quoted path given to writeFileSync/open(..., 'w')). */
export function shellWrites(cmd = '') {
  const out = new Set();
  const add = (p) => { const q = String(p ?? '').replace(/^['"]|['"]$/g, ''); if (q && !SCRATCH.test(q) && pathLike(q) && !/^[\d.]+$/.test(q)) out.add(q); };
  // inline scripts first, on the full text: the path is a quoted literal inside the call
  for (const m of cmd.matchAll(/\b(?:writeFileSync|appendFileSync)\(\s*['"`]([^'"`]+)['"`]/g)) add(m[1]);
  for (const m of cmd.matchAll(/\bopen\(\s*['"]([^'"]+)['"]\s*,\s*['"][wa]/g)) add(m[1]);
  // shell syntax only outside heredoc bodies
  const sh = cmd.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\2(?=\n|$)/g, '<<HEREDOC$3');
  for (const m of sh.matchAll(/(?:^|[\s;&|(])\d?>{1,2}\s*([^\s;&|<>()]+)/g)) add(m[1]);
  for (const m of sh.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>()]+)/g)) add(m[1]);
  for (const m of sh.matchAll(/\b(?:cp|mv)\s+(?:-\w+\s+)*[^\s;&|<>()]+\s+([^\s;&|<>()-][^\s;&|<>()]*)/g)) add(m[1]);
  return [...out];
}

const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const weighted = (t) => Math.round((t.input ?? 0) + 1.25 * (t.cacheWrite ?? 0) + 0.1 * (t.cacheRead ?? 0) + 5 * (t.output ?? 0));

export function emptyTrace() {
  return { sessionId: null, model: null, tools: {}, work: [], files: [], last: '', tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, weighted: 0 }, costUsd: null, turns: null };
}

/**
 * Follows Claude Code's `--output-format stream-json --verbose` lines. Usage is counted once per message id (a message streams
 * in several events); the final `result` event's totals win when present.
 */
export function claudeStreamTrace() {
  const t = emptyTrace();
  const files = new Set();
  const texts = [];
  const byMsg = new Map();
  let final = null;
  return {
    line(raw) {
      if (!raw || raw[0] !== '{') return;
      let e; try { e = JSON.parse(raw); } catch { return; }
      if (e.session_id) t.sessionId ??= e.session_id;
      if (e.type === 'system' && e.model) t.model ??= e.model;
      if (e.type === 'assistant' && e.message) {
        const m = e.message;
        if (m.model) t.model ??= m.model;
        if (m.usage && m.id) byMsg.set(m.id, m.usage);
        if (e.parent_tool_use_id) return; // a sub-agent's step: counted in tokens, not as the session's own action
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c.type === 'text' && c.text?.trim()) texts.push(one(c.text, 300));
          if (c.type !== 'tool_use') continue;
          t.tools[c.name] = (t.tools[c.name] ?? 0) + 1;
          const cmd = c.input?.command;
          if (c.name === 'Bash' && typeof cmd === 'string' && WORK.test(cmd)) t.work.push(one(cmd, 220));
          else if (EDIT_TOOLS.has(c.name) && c.input?.file_path) files.add(String(c.input.file_path).replace(homedir(), '~'));
          else if (/^mcp__/.test(c.name) && WORK_MCP.test(c.name.split('__').at(-1))) t.work.push(one(`${c.name.split('__').slice(1).join(' ')} ${JSON.stringify(c.input ?? {})}`, 220));
          if (c.name === 'Bash' && typeof cmd === 'string') for (const p of shellWrites(cmd)) files.add(p.replace(homedir(), '~'));
        }
      }
      if (e.type === 'result') {
        final = e;
        if (typeof e.result === 'string' && e.result.trim()) texts.push(one(e.result, 300));
      }
    },
    done() {
      const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      const add = (u) => { sum.input += u.input_tokens ?? 0; sum.cacheWrite += u.cache_creation_input_tokens ?? 0; sum.cacheRead += u.cache_read_input_tokens ?? 0; sum.output += u.output_tokens ?? 0; };
      if (final?.usage) add(final.usage); else for (const u of byMsg.values()) add(u);
      t.tokens = { ...sum, weighted: weighted(sum) };
      t.costUsd = typeof final?.total_cost_usd === 'number' ? final.total_cost_usd : null;
      t.turns = final?.num_turns ?? null;
      t.files = [...files];
      t.work = t.work.slice(-60);
      t.last = [...new Set(texts)].slice(-3).join(' / ').slice(-500);
      return t;
    },
  };
}

/** Pure: a trace for a plain-text CLI agent (no structure): only its last words. */
export function textTrace(output = '') {
  const t = emptyTrace();
  t.last = String(output).trim().split('\n').filter(Boolean).slice(-5).join(' / ').slice(-500);
  return t;
}

/** Pure: the readable last words of a session's output, whatever the runner printed (stream-json or text). */
export function lastWords(output = '', trace = null) {
  if (trace?.last) return trace.last;
  return textTrace(output).last;
}
