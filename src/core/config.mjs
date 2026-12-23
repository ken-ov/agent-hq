// Configuration: one JSON file (hq.config.json) for everything that differs between teams, one .env for secrets.
// Nothing else in the code names a person, a channel, a vendor id or a host.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Where the config and the workspace live. HQ_HOME lets one install serve several workspaces. */
export const HOME = resolve(process.env.HQ_HOME ?? ROOT);
export const CONFIG_FILE = process.env.HQ_CONFIG ?? join(HOME, 'hq.config.json');
export const EXAMPLE_CONFIG = join(ROOT, 'config/hq.config.example.json');
export const WORKSPACE = resolve(HOME, process.env.HQ_WORKSPACE ?? 'workspace');

export const DEFAULTS = {
  owner: { name: 'Owner', ids: {} },
  team: {},
  teamActivity: { silentHours: 24, workDays: [1, 2, 3, 4, 5], utcOffsetMinutes: 0 },
  adapters: { demo: { enabled: false } },
  runner: { type: 'claude-code', model: 'sonnet', maxSessions: 2, timeoutMin: 60 },
  dispatcher: { tickSeconds: 30, syncEveryMin: 5 },
  agents: [],
  reply: { minConfidence: 0.85, allowedChannels: [], ownerOnlyChannels: [] },
  stakeholders: [],
  guard: { writable: ['workspace/**'], deny: [] },
  judge: { enabled: true, model: 'sonnet', everyMin: 30, max: 8, hours: 48 },
  web: { port: 4400, user: 'admin' },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, over) {
  if (!isObj(base) || !isObj(over)) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

/** KEY=value lines; quotes stripped. Values are returned, never exported to process.env. */
/** The flow view's stages (src/core/health.mjs STAGES); an agent may name one with "stage". */
const FLOW_STAGES = ['manage', 'intake', 'triage', 'find', 'build', 'review', 'release', 'evolve'];

export function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

export function loadEnv(file = join(HOME, '.env')) {
  const fromFile = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return { ...fromFile, ...pick(process.env, Object.keys(fromFile)), ...pick(process.env, /^HQ_|_TOKEN$|_KEY$|_URL$|_PASSWORD$/) };
}
function pick(src, keys) {
  const test = keys instanceof RegExp ? (k) => keys.test(k) : (k) => keys.includes(k);
  return Object.fromEntries(Object.entries(src).filter(([k, v]) => test(k) && v !== undefined));
}

/** Errors that make a config unusable. Returns a list; empty = valid. */
export function validate(cfg) {
  const errors = [];
  if (!cfg.owner?.name) errors.push('owner.name is required');
  const ids = new Set();
  for (const a of cfg.agents ?? []) {
    if (!a.id || !/^[a-z][a-z0-9-]*$/.test(a.id)) errors.push(`agent id "${a.id}" must be kebab-case`);
    if (ids.has(a.id)) errors.push(`agent id "${a.id}" is defined twice`);
    ids.add(a.id);
    if (!['builder', 'reviewer', 'manager'].includes(a.kind ?? 'builder')) errors.push(`agent ${a.id}: kind must be builder, reviewer or manager`);
    if (a.stage && !FLOW_STAGES.includes(a.stage)) errors.push(`agent ${a.id}: stage must be one of ${FLOW_STAGES.join(', ')}`);
  }
  // The independence rule: a builder's work is graded by a different agent that is a reviewer.
  for (const a of cfg.agents ?? []) {
    if (!a.reviewedBy) continue;
    const r = cfg.agents.find((x) => x.id === a.reviewedBy);
    if (!r) errors.push(`agent ${a.id}: reviewedBy "${a.reviewedBy}" is not an agent`);
    else if (r.id === a.id) errors.push(`agent ${a.id} cannot review itself`);
    else if ((r.kind ?? 'builder') !== 'reviewer') errors.push(`agent ${a.id}: reviewer ${r.id} must have kind "reviewer"`);
  }
  if (!(cfg.judge?.everyMin > 0)) errors.push('judge.everyMin must be a positive number of minutes');
  if (!(cfg.reply?.minConfidence > 0 && cfg.reply.minConfidence <= 1)) errors.push('reply.minConfidence must be in (0, 1]');
  return errors;
}

let cached;
export function loadConfig({ file = CONFIG_FILE, fresh = false } = {}) {
  if (cached && !fresh) return cached;
  const source = existsSync(file) ? file : EXAMPLE_CONFIG;
  const cfg = merge(DEFAULTS, JSON.parse(readFileSync(source, 'utf8')));
  cfg._file = source;
  const errors = validate(cfg);
  if (errors.length) throw new Error(`invalid config ${source}:\n  - ${errors.join('\n  - ')}`);
  cached = cfg;
  return cfg;
}

/** Everyone the agents may tag or recognise, keyed by short name; the owner is "owner". */
export function people(cfg = loadConfig()) {
  return { owner: { ...cfg.owner, role: 'owner' }, ...cfg.team };
}

/** Is this external id (for one adapter) the owner? */
export const isOwner = (cfg, source, id) => Boolean(id) && cfg.owner.ids?.[source] === id;
/** Is this external id a teammate (not the owner)? */
export const isTeammate = (cfg, source, id) => Boolean(id) && Object.values(cfg.team).some((p) => p.ids?.[source] === id);
/** The minutes a session of this agent runs before the dispatcher kills it. */
export const sessionLimitMin = (cfg, agentId) => cfg.agents.find((a) => a.id === agentId)?.timeoutMin ?? cfg.runner.timeoutMin ?? 60;
