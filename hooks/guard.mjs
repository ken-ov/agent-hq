#!/usr/bin/env node
// Claude Code PreToolUse hook. Register it once (hq init prints the snippet for .claude/settings.json):
//   { "hooks": { "PreToolUse": [ { "matcher": "*", "hooks": [ { "type": "command", "command": "node <repo>/hooks/guard.mjs" } ] } ] } }
// Acts only in sessions the dispatcher started (HQ_AGENT in the env, which the agent cannot change); every other
// session passes untouched. Blocking = exit 2 with the reason on stderr, which Claude reads and follows.
// Fail closed: inside an agent session, any error here blocks the call (a crash exiting 1 would let it through).
const agent = process.env.HQ_AGENT;
if (!agent) process.exit(0);

try {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const { loadConfig, HOME } = await import('../src/core/config.mjs');
  const { decide } = await import('../src/core/guard.mjs');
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
