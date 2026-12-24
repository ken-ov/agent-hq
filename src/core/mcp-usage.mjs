// MCP tool names nothing calls. Every session re-reads the name of each MCP tool on every turn, deferred or not: about 20 tokens a
// name (measured with `claude -p /context`, 2026-12-24: 128 Linear names denied = 2.7k tokens less a turn). A server that grows, or
// a new one, brings names back unseen, so this counts them from sources no agent writes: what each stdio server offers (one
// `tools/list`), minus the names the user settings deny (`permissions.deny`), minus the tools any Claude Code transcript of the last
// `days` days called. The names left are paid for on every turn and used by nobody. No model.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const NAME_TOKENS = 20;
/** Unused names across all servers before it is worth a line: 30 names are about 0.6k tokens on every turn of every session. */
export const UNUSED_LIMIT = 30;

const rpc = (id, method, params = {}) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

/** Tool names one stdio MCP server offers: `initialize`, then `tools/list` page by page. Rejects when it does not answer in time. */
export function serverTools({ command, args = [], env = {} }, timeoutMs = 60e3) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    const names = [];
    let buf = '';
    const end = (err) => { clearTimeout(timer); child.kill(); if (err) reject(err); else resolve(names); };
    const timer = setTimeout(() => end(new Error(`no tools/list answer in ${timeoutMs / 1000} s`)), timeoutMs);
    child.on('error', end);
    child.stdin.on('error', end);
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        let m; try { m = JSON.parse(l); } catch { continue; } // a server may print a banner before it speaks JSON-RPC
        if (m.error) return end(new Error(m.error.message ?? 'MCP error'));
        if (m.id === 1) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${rpc(2, 'tools/list')}`);
        if (m.id !== 2) continue;
        names.push(...(m.result?.tools ?? []).map((t) => t.name));
        if (m.result?.nextCursor) child.stdin.write(rpc(2, 'tools/list', { cursor: m.result.nextCursor })); else return end();
      }
    });
    child.stdin.write(rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-hq-mcp-usage', version: '1' } }));
  });
}

/** Pure: grep's `uniq -c` lines ("  12 mcp__server__tool") -> Map(full tool name -> calls). */
export const parseCalls = (text = '') => new Map(String(text).split('\n').flatMap((l) => { const m = l.match(/^\s*(\d+)\s+(mcp__\S+)$/); return m ? [[m[2], Number(m[1])]] : []; }));

/** Calls per MCP tool in every Claude Code transcript changed in the last `days` days (routines and interactive sessions alike). */
export function mcpCalls(days = 30, projectsDir = join(homedir(), '.claude', 'projects')) {
  const script = `find "$1" -name '*.jsonl' -mtime "-$2" -print0 | xargs -0 grep -ohE '"type":"tool_use","id":"[^"]+","name":"mcp__[^"]+"' | sed -E 's/.*"name":"//;s/"$//' | sort | uniq -c`;
  const r = spawnSync('sh', ['-c', script, 'sh', projectsDir, String(days)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60e3 });
  if (r.error) throw r.error;
  return parseCalls(r.stdout);
}

/** Pure: is this full tool name switched off by a deny entry (the exact name, or its whole server `mcp__<server>`)? */
export const denied = (name, deny = []) => deny.some((d) => d === name || name.startsWith(`${d}__`));

/** Pure: per server, the names a session still carries and those of them nothing called. `offered` is { server: [tool names] }. */
export function unusedTools(offered = {}, deny = [], calls = new Map()) {
  return Object.entries(offered).map(([server, tools]) => {
    const loaded = tools.map((t) => `mcp__${server}__${t}`).filter((n) => !denied(n, deny));
    return { server, loaded: loaded.length, unused: loaded.filter((n) => !calls.get(n)) };
  });
}

/** Pure: the one line to act on, or null while the unused names stay within the limit. */
export function unusedLine(rows = [], days = 30, limit = UNUSED_LIMIT) {
  const n = rows.reduce((s, r) => s + r.unused.length, 0);
  if (n <= limit) return null;
  const per = rows.filter((r) => r.unused.length).map((r) => `${r.server} ${r.unused.length} of ${r.loaded}`).join(', ');
  return `MCP-UNUSED ${n} tool names (about ${(n * NAME_TOKENS / 1000).toFixed(1)}k tokens on every turn) had no call in ${days} d (limit ${limit}): ${per}. Add them to permissions.deny in ~/.claude/settings.json, or take the server off the sessions that never call it`;
}

/** The whole check for the stdio servers of ~/.claude.json. A server that cannot be listed is reported, never counted as clean. */
export async function mcpUnused({ days = 30, home = homedir(), only = null } = {}) {
  const json = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {});
  const servers = Object.entries(json(join(home, '.claude.json')).mcpServers ?? {})
    .filter(([name, s]) => s?.command && (s.type ?? 'stdio') === 'stdio' && (!only || only.includes(name)));
  const listed = await Promise.all(servers.map(([name, s]) => serverTools(s).then((tools) => ({ name, tools }), (e) => ({ name, error: e.message }))));
  const offered = Object.fromEntries(listed.filter((l) => l.tools).map((l) => [l.name, l.tools]));
  const rows = unusedTools(offered, json(join(home, '.claude', 'settings.json')).permissions?.deny ?? [], mcpCalls(days, join(home, '.claude', 'projects')));
  return { days, rows, failed: listed.filter((l) => l.error), line: unusedLine(rows, days) };
}

/** Text for a terminal: one row a server, the line to act on, and the names when asked. */
export function unusedText(u, names = false) {
  return [
    ...u.rows.map((r) => `${r.server}: ${r.loaded} tool names loaded, ${r.unused.length} with no call in ${u.days} d`),
    ...u.failed.map((f) => `${f.name}: could not list its tools (${f.error}); not counted`),
    u.line ?? `MCP tool names: within the limit of ${UNUSED_LIMIT} unused.`,
    ...(names ? u.rows.flatMap((r) => r.unused) : []),
  ].join('\n');
}
