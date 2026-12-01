// Any CLI agent that reads its prompt on stdin (Codex `codex exec -`, Aider, a script of your own).
// Options: command: ["codex", "exec", "-"]. "{agent}" and "{model}" in an argument are replaced.
// askCommand (optional): argv for the outcome judge's single call; it gets the judge's instructions and the dossier on stdin and
// must print the answer. Without it the judge is off for this runner.
import { defineRunner, spawnWithPrompt, runOnce } from './base.mjs';
import { textTrace } from './trace.mjs';

export default defineRunner({
  id: 'command',
  create(options) {
    if (!Array.isArray(options.command) || !options.command.length) throw new Error('runner.command must be a non-empty array, e.g. ["codex", "exec", "-"]');
    return {
      start({ agent, prompt, env, cwd }) {
        const [cmd, ...args] = options.command.map((a) => a.replaceAll('{agent}', agent.id).replaceAll('{model}', agent.model ?? options.model ?? ''));
        const s = spawnWithPrompt(cmd, args, { prompt, env, cwd });
        return { ...s, done: s.done.then((r) => ({ ...r, trace: textTrace(r.output) })) };
      },
      ...(Array.isArray(options.askCommand) && options.askCommand.length ? {
        async ask({ system, input, model, env }) {
          const [cmd, ...args] = options.askCommand.map((a) => a.replaceAll('{model}', model ?? options.model ?? ''));
          const r = await runOnce(cmd, args, { input: `${system}\n\n---\n\n${input}`, env });
          return r.code === 0 ? { text: r.stdout } : { error: String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 300) };
        },
      } : {}),
    };
  },
});
