// Claude Code, headless (`claude -p`). The prompt goes on stdin. HQ_AGENT in the env tells the guard hook
// (hooks/guard.mjs, passed with --settings) which agent this session is, so every tool call is checked against that agent's fences.
// Options (hq.config.json "runner"): model, args (extra CLI flags, e.g. ["--permission-mode", "acceptEdits"]), bin.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineRunner, spawnWithPrompt } from './base.mjs';

const GUARD = resolve(dirname(fileURLToPath(import.meta.url)), '../../hooks/guard.mjs');
/** The guard hook is passed on every start, so it applies whatever folder the agent works in. */
export const GUARD_SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${GUARD}"` }] }] } });

export default defineRunner({
  id: 'claude-code',
  create(options) {
    return {
      start({ agent, prompt, env, cwd }) {
        const args = ['-p', '--model', agent.model ?? options.model ?? 'sonnet', '--settings', GUARD_SETTINGS, ...(options.args ?? ['--permission-mode', 'acceptEdits'])];
        return spawnWithPrompt(options.bin ?? 'claude', args, { prompt, env, cwd });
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
