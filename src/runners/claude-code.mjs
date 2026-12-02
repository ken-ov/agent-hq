// Claude Code, headless (`claude -p`). The prompt goes on stdin. HQ_AGENT in the env tells the guard hook
// (src/core/guard.mjs run as a hook, passed with --settings) which agent this session is, so every tool call is checked against that agent's fences.
// Options (hq.config.json "runner"): model, args (extra CLI flags, e.g. ["--permission-mode", "acceptEdits"]), bin.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineRunner, spawnWithPrompt, runOnce } from './base.mjs';
import { claudeStreamTrace } from './trace.mjs';

const GUARD = resolve(dirname(fileURLToPath(import.meta.url)), '../core/guard.mjs');
/** The guard hook is passed on every start, so it applies whatever folder the agent works in. */
export const GUARD_SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${GUARD}"` }] }] } });

export default defineRunner({
  id: 'claude-code',
  create(options) {
    return {
      // stream-json: every tool call and the token use arrive as lines, so the trace sees the whole session, not a 64 KB tail.
      start({ agent, prompt, env, cwd, onLine }) {
        const args = ['-p', '--model', agent.model ?? options.model ?? 'sonnet', '--settings', GUARD_SETTINGS,
          '--output-format', 'stream-json', '--verbose', ...(options.args ?? ['--permission-mode', 'acceptEdits'])];
        const trace = claudeStreamTrace();
        const s = spawnWithPrompt(options.bin ?? 'claude', args, { prompt, env, cwd, onLine: (l) => { trace.line(l); onLine?.(l); } });
        return { ...s, done: s.done.then((r) => ({ ...r, trace: trace.done() })) };
      },
      /** One model call with no tools, no MCP servers, no saved session, in an empty folder: the outcome judge. */
      async ask({ system, input, model, env }) {
        const cwd = mkdtempSync(join(tmpdir(), 'hq-judge-'));
        try {
          const r = await runOnce(options.bin ?? 'claude', ['-p', '--model', model ?? options.model ?? 'sonnet', '--system-prompt', system,
            '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json'], { input, env, cwd });
          let j = null; try { j = JSON.parse(r.stdout); } catch { /* not JSON: an error text */ }
          if (j?.is_error) return { error: String(j.result ?? 'error').slice(0, 300) };
          if (r.code !== 0) return { error: String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 300) };
          return { text: String(j?.result ?? r.stdout) };
        } finally { rmSync(cwd, { recursive: true, force: true }); }
      },
    };
  },
  /** "Claude usage limit reached. Your limit will reset at 5pm" and similar: wait an hour, or until the stated hour. */
  limitReset(output) {
    if (!/(usage|weekly|daily|session|hourly|5-hour|rate) limit|limit reached|hit your [\w -]*limit/i.test(output)) return null;
    const m = output.match(/reset[s]? (?:at )?(\d{1,2})(?::(\d\d))?\s*(am|pm)/i);
    const at = new Date();
    if (m) {
      at.setHours((Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0), Number(m[2] ?? 0), 0, 0);
      if (at < new Date()) at.setDate(at.getDate() + 1);
      return at;
    }
    return new Date(Date.now() + 36e5);
  },
});
