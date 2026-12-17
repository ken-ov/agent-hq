// Agent runners: what actually executes an agent session. The dispatcher only knows this contract:
//
//   defineRunner({ id, create(options) { return { start({ agent, prompt, env, cwd }) -> session } } })
//   runner.resumes = true   optional: start({ resume: trace.sessionId }) continues a session the usage limit killed (src/core/resume.mjs)
//   session = { pid, done: Promise<{ code, output, trace? }>, kill() }   trace: see trace.mjs (what the session really did)
//   runner.ask({ system, input, model, env }) -> { text } | { error }   optional: one tool-less model call (the outcome judge)
//   runner.limitReset(output) -> Date | null   // a usage-limit message in the output: stop starting sessions until then
//
// Add a runner (another CLI agent, a remote API) = one module + one line in RUNNERS.
import claudeCode from './claude-code.mjs';
import command from './command.mjs';

export { defineRunner, spawnWithPrompt } from './base.mjs';

export const RUNNERS = Object.fromEntries([claudeCode, command].map((r) => [r.id, r]));

/** Credentials a runner may need from .env; passed to the session, never to the store or the board. */
export const RUNNER_SECRETS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];

export const BASH_MAX_OUTPUT = 12000;
export function loadRunner(cfg, env = {}) {
  const spec = RUNNERS[cfg.runner.type];
  if (!spec) throw new Error(`runner.type "${cfg.runner.type}" is unknown (have: ${Object.keys(RUNNERS).join(', ')})`);
  const secrets = Object.fromEntries(RUNNER_SECRETS.filter((k) => env[k]).map((k) => [k, env[k]]));
  const runner = spec.create(cfg.runner);
  return {
    ...spec, ...runner,
    // Every tool result is re-read on every later turn; a long Bash output is cut at runner.bashMaxOutput chars (Claude Code's
    // BASH_MAX_OUTPUT_LENGTH, default here 12000) so one log dump does not raise the cost of the rest of the session.
    start: (opts) => runner.start({ ...opts, env: { BASH_MAX_OUTPUT_LENGTH: String(cfg.runner.bashMaxOutput ?? BASH_MAX_OUTPUT), ...secrets, ...opts.env } }),
    ask: runner.ask ? (opts) => runner.ask({ ...opts, env: { ...secrets, ...opts.env } }) : null,
  };
}
