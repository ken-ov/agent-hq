// Every test file runs in its own process (node --test): give it a fresh home before any module reads the env.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HOME = mkdtempSync(join(tmpdir(), 'agent-hq-test-'));
process.env.HQ_HOME = HOME;
delete process.env.HQ_WEB_PASSWORD;

export const CONFIG = {
  owner: { name: 'Owner', ids: { demo: 'u-owner' } },
  team: { alice: { name: 'Alice', ids: { demo: 'u-alice' } } },
  adapters: { demo: { enabled: true } },
  runner: { type: 'command', command: ['true'], maxSessions: 1 },
  agents: [
    { id: 'triage', kind: 'builder', roles: ['pm'], reviewedBy: 'supervisor' },
    { id: 'supervisor', kind: 'reviewer' },
  ],
  reply: { minConfidence: 0.85, allowedChannels: ['#team'] },
};
writeFileSync(join(HOME, 'hq.config.json'), JSON.stringify(CONFIG));

export const minutesAgo = (m) => new Date(Date.now() - m * 60e3).toISOString();
