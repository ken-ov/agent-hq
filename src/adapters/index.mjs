// The adapter registry. Adding a service = one module that calls defineAdapter() + one line here.
// Which ones run is decided by hq.config.json ("adapters": { "<id>": { "enabled": true, ...options } }) and the .env.
import slack from './chat/slack.mjs';
import linear from './tracker/linear.mjs';
import githubIssues from './tracker/github.mjs';
import gmail from './mail/gmail.mjs';
import sentry from './alerts/sentry.mjs';
import demo from './demo/demo.mjs';
import { sinkFor } from '../core/sink.mjs';

export const REGISTRY = Object.fromEntries([slack, linear, githubIssues, gmail, sentry, demo].map((a) => [a.id, a]));

/**
 * The adapters this config enables, each created with its own context. A missing secret makes the adapter
 * "skipped" (with the reason), never a crash: a team turns services on one at a time.
 */
export function loadAdapters(cfg, env, { log = () => {} } = {}) {
  const ready = [];
  const skipped = [];
  for (const [id, options] of Object.entries(cfg.adapters ?? {})) {
    if (!options?.enabled) continue;
    const spec = REGISTRY[id];
    if (!spec) { skipped.push({ id, reason: 'unknown adapter (not in src/adapters/index.mjs)' }); continue; }
    const missing = spec.env.filter((k) => !env[k]);
    if (missing.length) { skipped.push({ id, reason: `missing ${missing.join(', ')} in .env` }); continue; }
    const instance = spec.create({ options, env, cfg, sink: sinkFor(id), log: (...a) => log(`[${id}]`, ...a) });
    ready.push({ id, kind: spec.kind, ...instance });
  }
  return { ready, skipped };
}

/** The first enabled adapter of a kind that can do `action` (e.g. the chat adapter that can post). */
export const capable = (adapters, action, source) =>
  adapters.find((a) => typeof a[action] === 'function' && (!source || a.id === source));
