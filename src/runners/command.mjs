// Any CLI agent that reads its prompt on stdin (Codex `codex exec -`, Aider, a script of your own).
// Options: command: ["codex", "exec", "-"]. "{agent}" and "{model}" in an argument are replaced.
import { defineRunner, spawnWithPrompt } from './base.mjs';

export default defineRunner({
  id: 'command',
  create(options) {
    if (!Array.isArray(options.command) || !options.command.length) throw new Error('runner.command must be a non-empty array, e.g. ["codex", "exec", "-"]');
    return {
      start({ agent, prompt, env, cwd }) {
        const [cmd, ...args] = options.command.map((a) => a.replaceAll('{agent}', agent.id).replaceAll('{model}', agent.model ?? options.model ?? ''));
        return spawnWithPrompt(cmd, args, { prompt, env, cwd });
      },
    };
  },
});
