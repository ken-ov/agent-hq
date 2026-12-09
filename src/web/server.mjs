// The board: one realtime page for what the agents did and what needs the owner.
// Local: http://127.0.0.1:<web.port> with no password. Anything else (a LAN client, a Cloudflare Tunnel) needs Basic auth
// with HQ_WEB_PASSWORD; with no password set, remote requests are refused (fail closed).
// Realtime: the snapshot is rebuilt every few seconds and pushed over Server-Sent Events only when it changed.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, createHash } from 'node:crypto';
import { openItems, setStatus } from '../core/inbox.mjs';
import { status } from '../core/board.mjs';
import { tasks, redoItems, stopped, ws } from '../core/workspace.mjs';
import { all, kv } from '../core/store.mjs';
import { outbox } from '../core/gates.mjs';
import { agentsHealth, attention, pipeline, shipped, recentRuns, STAGES } from '../core/health.mjs';
import { effect } from '../core/effect.mjs';
import { list as sessionList, detail as sessionDetail } from '../core/sessions.mjs';

// Effectiveness reads git and every verdict: rebuilt at most once a minute, not on every 4 s snapshot.
let effectCache = { at: 0, value: null };
function effectCached(cfg) {
  if (Date.now() - effectCache.at < 60e3) return effectCache.value;
  try { effectCache = { at: Date.now(), value: effect(cfg) }; } catch { effectCache = { at: Date.now(), value: null }; }
  return effectCache.value;
}
export const resetEffectCache = () => { effectCache = { at: 0, value: null }; };

const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'page.html');
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Local = loopback socket and no proxy header (a tunnel connects from loopback too, but always adds one). */
export function isLocal(req) {
  const proxied = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded'].some((h) => req.headers[h]);
  return LOOPBACK.has(req.socket.remoteAddress) && !proxied;
}

function authorized(req, user, password) {
  if (isLocal(req)) return true;
  if (!password) return false;
  const given = Buffer.from((req.headers.authorization ?? '').replace(/^Basic\s+/i, ''), 'base64').toString();
  const want = `${user}:${password}`;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}

export function snapshot(cfg) {
  const st = status(cfg);
  const inbox = openItems();
  const lessons = (() => { try { return readFileSync(ws('lessons.md'), 'utf8').split('\n').filter((l) => l.startsWith('- ')).slice(-8).reverse(); } catch { return []; } })();
  return {
    owner: cfg.owner.name,
    // id -> display name for every person in the config, so the page shows <@U123> as @Name.
    names: Object.fromEntries([cfg.owner, ...Object.values(cfg.team)].flatMap((p) => Object.values(p.ids ?? {}).map((id) => [id, p.name]))),
    stopped: stopped(),
    needs: inbox.filter((item) => item.status === 'drafted'),
    agentInbox: inbox.filter((item) => item.status === 'open'),
    tasks: tasks().sort((a, b) => b.mtime - a.mtime),
    redo: redoItems().filter((r) => r.status === 'open'),
    lessons,
    status: st,
    alerts: all("SELECT * FROM alerts WHERE status = 'open' ORDER BY last_seen DESC LIMIT 20"),
    // The views added for the overview, Agent health, Agents flow and Effectiveness.
    pipeline: pipeline(),
    shipped: shipped(7),
    agents: agentsHealth(cfg),
    stages: STAGES,
    attention: attention(cfg),
    runs: recentRuns(25),
    sourcesEnabled: Object.entries(cfg.adapters ?? {}).filter(([, o]) => o?.enabled).map(([id]) => id),
    effect: effectCached(cfg),
    sessions: sessionList(),
    judge: { last: kv('judge:last') },
    // What stops every start (with status.limitUntil), for a bar on every view; and the posts only the owner sends.
    auth: (() => { try { return JSON.parse(kv('auth:error')); } catch { return null; } })(),
    outbox: outbox(),
  };
}

export function createWebServer(cfg, env, { log = console.log } = {}) {
  const user = cfg.web.user ?? 'admin';
  const password = env.HQ_WEB_PASSWORD ?? '';
  const clients = new Set();
  let last = '';
  let current = null;

  const refresh = () => {
    try {
      current = snapshot(cfg);
      const body = JSON.stringify(current);
      if (body === last) return;
      last = body;
      rebuilt = new Date().toISOString();
      for (const res of clients) res.write(`data: ${body}\n\n`);
    } catch (e) { log(`snapshot failed: ${e.message}`); }
  };
  const timer = setInterval(refresh, 4000);
  timer.unref?.();
  // A beat every 15 s, so an open page can tell "nothing changed" from "the connection died" and show Stale instead of Live.
  let rebuilt = new Date().toISOString();
  const beat = setInterval(() => { for (const res of clients) res.write(`event: beat\ndata: ${JSON.stringify({ at: new Date().toISOString(), rebuilt })}\n\n`); }, 15e3);
  beat.unref?.();

  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  const server = createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.url === '/healthz') return json(res, 200, { ok: true });
    if (!authorized(req, user, password)) {
      if (!password && !isLocal(req)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Remote access is off: set HQ_WEB_PASSWORD in .env\n'); }
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="agent-hq"' });
      return res.end();
    }
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'" });
      return res.end(readFileSync(PAGE));
    }
    if (req.method === 'GET' && url.pathname === '/api/snapshot') { refresh(); return json(res, 200, current); }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      refresh();
      res.write(`data: ${last}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    const sd = url.pathname.match(/^\/api\/session\/([A-Za-z0-9-]{2,64})$/);
    if (req.method === 'GET' && sd) { const d = sessionDetail(sd[1]); return d ? json(res, 200, d) : json(res, 404, { error: 'not found' }); }
    // The owner's two actions on an item. Same-origin only, so another site cannot post them from the owner's browser.
    const act = url.pathname.match(/^\/api\/items\/(\d+)\/(done|dismiss)$/);
    if (req.method === 'POST' && act) {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'cross-origin' });
      try { setStatus(act[1], act[2] === 'done' ? 'done' : 'dismissed', { note: `${act[2]} on the board` }); refresh(); return json(res, 200, { ok: true }); } catch (e) { return json(res, 404, { error: e.message }); }
    }
    return json(res, 404, { error: 'not found' });
  });
  server.on('close', () => { clearInterval(timer); clearInterval(beat); });
  return server;
}
