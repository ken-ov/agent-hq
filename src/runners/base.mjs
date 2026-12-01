// Shared pieces of every runner (kept out of index.mjs so runner modules never import the registry).
import { spawn } from 'node:child_process';

export function defineRunner(spec) {
  if (!spec?.id || typeof spec.create !== 'function') throw new Error('a runner needs an id and create(options)');
  return { limitReset: () => null, ...spec };
}

/**
 * Spawn a process with the prompt on stdin; keeps the last 64 KB of output. Shared by every CLI runner.
 * `onLine` (optional) sees every complete stdout line, so a runner can follow a long structured stream the 64 KB tail would cut.
 */
export function spawnWithPrompt(cmd, args, { prompt, env, cwd, onLine }) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let partial = '';
  const keep = (b) => { output = (output + b).slice(-65536); };
  child.stdout.on('data', (b) => {
    keep(b);
    if (!onLine) return;
    const lines = (partial + b).split('\n');
    partial = lines.pop();
    for (const l of lines) { try { onLine(l); } catch { /* a bad line never kills the session */ } }
  });
  child.stdout.on('end', () => { if (onLine && partial) { try { onLine(partial); } catch { /* ignore */ } } });
  child.stderr.on('data', keep);
  child.stdin.on('error', () => { /* the process may exit before reading stdin */ });
  child.stdin.end(prompt);
  const done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: -1, output: `${output}\n${e.message}` }));
    child.on('close', (code) => resolve({ code, output }));
  });
  return { pid: child.pid, done, kill: () => child.kill('SIGTERM') };
}

/** Run a process once with input on stdin and wait (the judge's single model call). Resolves { code, stdout, stderr }. */
export function runOnce(cmd, args, { input = '', env, cwd, timeoutMs = 180e3 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
