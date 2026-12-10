// The MCP servers every Claude Code session loads (the runner user's ~/.claude.json `mcpServers`, stdio): one `initialize` each,
// hourly from the dispatcher, each recorded as the source `mcp:<name>`, so a dead server is on the attention list (`hq status`,
// the board, the audit) instead of only in run files. A dead MCP server fails every session's tools quietly: seen live, two
// servers with a broken npx cache ("Cannot find module" under ~/.npm/_npx/<hash>/) failed in every session for a week while the
// run files said so. That cache is repaired here: the dir is moved aside (kept, reversible) and the probe retried once, so npx
// installs a fresh copy. No model.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sourceOk, sourceFailed } from './board.mjs';

export const MCP_EVERY_MIN = 60;
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-hq-mcp-health', version: '1' } } });

/** Pure: ~/.claude.json -> its stdio MCP servers [{ name, command, args, env }]; http/sse servers are not started here. */
export const stdioServers = (cfg = {}) => Object.entries(cfg.mcpServers ?? {})
  .filter(([, s]) => s?.command && (s.type ?? 'stdio') === 'stdio')
  .map(([name, s]) => ({ name, command: s.command, args: s.args ?? [], env: s.env ?? {} }));

/** Pure: a failed start's output -> the npx cache dir it broke in (~/.npm/_npx/<hash>), or null when it is not a missing module. */
export const brokenNpxDir = (text = '') => {
  if (!/Cannot find module|ERR_MODULE_NOT_FOUND/.test(text)) return null;
  return text.match(/(\/[^\s'"]*\/\.npm\/_npx\/[0-9a-f]+)\//)?.[1] ?? null;
};

/** Pure: the server's stdout -> it answered `initialize`. */
export const answered = (out = '') => String(out).split('\n').some((l) => { try { const m = JSON.parse(l); return m?.id === 1 && !!m.result; } catch { return false; } });

/** Start the server with `initialize` on stdin (EOF after it): { ok: true } once it answers, else { ok: false, error }. */
export function probe(s, timeoutMs = 60e3) {
  return new Promise((done) => {
    let out = ''; let err = ''; let settled = false;
    const child = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill(); } catch { /* gone */ } done(r); };
    const timer = setTimeout(() => finish({ ok: false, error: `no answer in ${Math.round(timeoutMs / 1e3)} s ${err.trim()}`.trim() }), timeoutMs);
    child.stdout.on('data', (b) => { out += b; if (answered(out)) finish({ ok: true }); });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', (code) => finish(answered(out) ? { ok: true } : { ok: false, error: err.trim() || `exit ${code}` }));
    child.stdin.on('error', () => { /* the server may exit before reading */ });
    child.stdin.end(`${INIT}\n`);
  });
}

/** Probe each server once and record it; a broken npx cache is moved aside and probed again. [{ name, ok, repaired?, error? }] */
export async function probeMcp({ file = join(homedir(), '.claude.json') } = {}) {
  let cfg; try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  const out = [];
  for (const s of stdioServers(cfg)) {
    let r = await probe(s);
    const dir = r.ok ? null : brokenNpxDir(r.error);
    if (dir && existsSync(dir)) {
      const aside = `${dir}.broken-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
      renameSync(dir, existsSync(aside) ? `${aside}-${Date.now()}` : aside);
      r = { ...(await probe(s, 180e3)), repaired: dir };
    }
    if (r.ok) sourceOk(`mcp:${s.name}`, r.repaired ? { repaired: r.repaired } : {});
    else sourceFailed(`mcp:${s.name}`, r.error.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4).join(' | '));
    out.push({ name: s.name, ...r });
  }
  return out;
}
