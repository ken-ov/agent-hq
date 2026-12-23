// Token rules every session and every subagent gets. Each turn re-reads the whole session, so the number of turns is half the bill:
// on one deployment 91% of a builder's turns carried a single tool call, and 10% to 36% of all turns were a lone read straight after
// a lone read. Plain text with no single quote: the Claude Code runner also passes it through a shell hook (SubagentStart).
export const BATCH_NOTICE = 'FEWER TURNS (token budget): every turn re-reads the whole session. Send reads that do not depend on each other (files, git, the tracker, curl) as parallel tool calls in ONE message, or as one shell call with a header per part; make one edit per file with all its changes. This changes how checks are sent, never which checks you make.';
