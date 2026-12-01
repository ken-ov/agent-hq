// Shared pieces of every runner (kept out of index.mjs so runner modules never import the registry).
import { spawn } from 'node:child_process';

export function defineRunner(spec) {
  if (!spec?.id || typeof spec.create !== 'function') throw new Error('a runner needs an id and create(options)');
  return { limitReset: () => null, ...spec };
}

/** Spawn a process with the prompt on stdin; keeps the last 64 KB of output. Shared by every CLI runner. */
export function spawnWithPrompt(cmd, args, { prompt, env, cwd }) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  const keep = (b) => { output = (output + b).slice(-65536); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.stdin.on('error', () => { /* the process may exit before reading stdin */ });
  child.stdin.end(prompt);
  const done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: -1, output: `${output}\n${e.message}` }));
    child.on('close', (code) => resolve({ code, output }));
  });
  return { pid: child.pid, done, kill: () => child.kill('SIGTERM') };
}
