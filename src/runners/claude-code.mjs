// Claude Code, headless (`claude -p`). The prompt goes on stdin. HQ_AGENT in the env tells the guard hook
// (src/core/guard.mjs run as a hook, passed with --settings) which agent this session is, so every tool call is checked against that agent's fences.
// Options (hq.config.json "runner"): model, args (extra CLI flags, e.g. ["--permission-mode", "acceptEdits"]), bin,
// tools (the built-in tools a session starts with; false = all of Claude Code's).
// An agent with "browser": true starts with --chrome (Claude in Chrome in the owner's signed-in Chrome, works headless), so a
// browser step (e-signing, a UI check on a test or live site) is the agent's own and never parked on the owner.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineRunner, spawnWithPrompt, runOnce } from './base.mjs';
import { claudeStreamTrace } from './trace.mjs';
import { BATCH_NOTICE } from '../core/token-rules.mjs';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const GUARD = resolve(dirname(fileURLToPath(import.meta.url)), '../core/guard.mjs');
const AFTER_COMPACT = resolve(dirname(fileURLToPath(import.meta.url)), '../core/after-compact.mjs');
/**
 * The built-in tools a session starts with. Tool definitions and skill listings are re-read on every turn: with every built-in tool and
 * the bundled and claude.ai-synced skills a headless session carried 43.9k tokens before its prompt (`claude -p /context`), with this
 * list and the two skill settings 22.1k. On the deployment this was measured on, agents and their subagents called no other built-in
 * tool in 30 days (Bash covers search), and no skill but the owner's own. MCP tools, --chrome and the owner's skills are not affected.
 * `runner.tools` in hq.config.json replaces the list; `false` keeps every tool.
 */
export const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Agent', 'Skill', 'ToolSearch', 'SendMessage', 'Monitor', 'WebFetch', 'WebSearch', 'TaskStop', 'ListAgents'];
export const toolArgs = (tools) => (tools === false ? [] : ['--tools', (Array.isArray(tools) ? tools : TOOLS).join(',')]);
/**
 * The guard hook is passed on every start, so it applies whatever folder the agent works in. The second hook runs after a
 * compaction only and prints the batching rules again, which the summary drops (src/core/after-compact.mjs). The third hands the
 * batching rule to every subagent: its brief is written by the parent session and it reads no procedure file.
 */
/**
 * `runner.nameOnlySkills` in hq.config.json: skills a session lists by name only. The skill list is re-read on every turn; a skill
 * named here keeps its name and still loads when called by name, only its description (the text that makes a session reach for it
 * unasked) is not sent. Name only skills your agents never call; a rule skill an agent must reach for stays out of the list.
 */
export const guardSettings = (nameOnlySkills = []) => JSON.stringify({ disableBundledSkills: true, syncClaudeAiSkills: false, ...(nameOnlySkills.length ? { skillOverrides: Object.fromEntries(nameOnlySkills.map((n) => [n, 'name-only'])) } : {}), hooks: {
  SubagentStart: [{ hooks: [{ type: 'command', command: `printf '%s' '${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: BATCH_NOTICE } })}'` }] }],
  PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${GUARD}"` }] }],
  SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: `"${process.execPath}" "${AFTER_COMPACT}"` }] }],
} });
export const GUARD_SETTINGS = guardSettings();

export default defineRunner({
  id: 'claude-code',
  create(options) {
    return {
      resumes: true, // start({ resume }) continues that session id (src/core/resume.mjs)
      // stream-json: every tool call and the token use arrive as lines, so the trace sees the whole session, not a 64 KB tail.
      start({ agent, prompt, env, cwd, onLine, resume }) {
        const args = ['-p', ...(resume ? ['--resume', resume] : []), '--model', agent.model ?? options.model ?? 'sonnet', ...(agent.effort ? ['--effort', agent.effort] : []), ...(agent.browser ? ['--chrome'] : []), ...toolArgs(options.tools), '--settings', guardSettings(options.nameOnlySkills),
          '--output-format', 'stream-json', '--verbose', ...(options.args ?? ['--permission-mode', 'acceptEdits'])];
        const trace = claudeStreamTrace();
        // A builder runs its subagents in the foreground: a headless session that ends its turn while a background subagent is still
        // writing code exits and the subagent's work dies uncommitted (four builder sessions in 7 days on one deployment, 1.8 M tokens).
        // With CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 an Agent call returns the subagent's report inline; parallel calls in one message
        // still run side by side.
        const fg = agent.kind === 'builder' ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } : {};
        // Token tuning only, set per agent: compactWindow = the context size (tokens) auto-compaction counts against, for long sessions
        // that re-read a growing context every turn; cache5m = the 5 minute prompt cache (a write costs 1.25x input, the 1 hour one 2x),
        // worth it only for agents that seldom wait over 5 minutes between turns (not a builder waiting on tests).
        const tune = { ...(agent.compactWindow ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(agent.compactWindow) } : {}), ...(agent.cache5m ? { FORCE_PROMPT_CACHING_5M: '1' } : {}) };
        const s = spawnWithPrompt(options.bin ?? 'claude', args, { prompt, env: { ...env, ...tune, ...fg }, cwd, onLine: (l) => { trace.line(l); onLine?.(l); } });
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
    // "resets 9am", "resets 4:40pm", "resets Dec 9 at 9am" (the dated form, 2026-12-07, was read as "in one hour" before).
    const m = output.match(/reset[s]?\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)/i);
    const now = new Date();
    const at = new Date(now);
    if (m) {
      at.setHours((Number(m[3]) % 12) + (/pm/i.test(m[5]) ? 12 : 0), Number(m[4] ?? 0), 0, 0);
      const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
      if (month >= 0) { at.setMonth(month, Number(m[2])); if (at < now) at.setFullYear(at.getFullYear() + 1); } else if (at < now) at.setDate(at.getDate() + 1);
      return at;
    }
    return new Date(Date.now() + 36e5);
  },
});
