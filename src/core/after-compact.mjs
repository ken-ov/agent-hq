#!/usr/bin/env node
// SessionStart hook (matcher "compact", passed with --settings by the Claude Code runner): gives an agent session its token rules
// back after a compaction. The summary keeps what was done and drops how to work: on one deployment 39% of an agent's turns carried
// a single tool call before the first compaction and 93% after it, each re-reading about 100k tokens.
// Prints nothing for a session that is not an agent's (no HQ_AGENT) and for any other session start. Never blocks: every error exits 0.
import { readFileSync } from 'node:fs';

try {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  if (process.env.HQ_AGENT && input.source === 'compact') {
    console.log([
      'AFTER COMPACTION: the summary above dropped your token rules. Every turn re-reads the whole context, so:',
      '- Send reads that do not depend on each other as parallel tool calls in one message, or as one shell call with an `echo ---<part>` header per part. No turn for a lone date, git status, git fetch, sed, grep or cat.',
      '- Do not read or probe again what the summary already states.',
      '- This changes how checks are sent, not which checks you make.',
      'First, in ONE message, re-read your procedure and your notes for this run, then go on from the first step that is not done.',
    ].join('\n'));
  }
} catch { /* a hook that fails here must not stop the session */ }
process.exit(0);
