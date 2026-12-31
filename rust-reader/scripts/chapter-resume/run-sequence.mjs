// Own a fresh, short-lived Rust instance. Never attach to an existing library.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRoot, options } from './sequence-options.mjs';

const config = options(process.argv.slice(2), true);
const binary = realpathSync(resolve(config.backendExe));
assert(statSync(binary).isFile(), 'existing Rust binary is required; this runner never builds');
const ui = realpathSync(resolve(config.root, 'rust-reader/web-ui'));
assert(statSync(resolve(ui, 'index.html')).isFile(), 'selected product UI is missing');
const scratch = resolve(defaultRoot, '.scratch/chapter-sequence');
mkdirSync(scratch, { recursive: true });
// mkdtemp creates the empty directory atomically. No existing state is cleared.
const data = mkdtempSync(resolve(scratch, 'synthetic-'));
const args = ['--no-open', '--port', '0', '--ui-dir', ui, '--data-dir', data];
console.log(JSON.stringify({ action: 'instance', binary, ui, data, args }));
const server = spawn(binary, args, { cwd: defaultRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const serverClosed = once(server, 'close');
// Attach immediately, including the spawn-error path; never emit raw startup text.
serverClosed.catch(() => {});
let child, interrupted = false;
const interrupt = () => { interrupted = true; child?.kill(); server.kill(); };
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
server.stderr.resume();
try {
  const { backend, token } = await new Promise((resolveReady, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(Error('owned Rust startup timed out')), 15000);
    const ready = value => { clearTimeout(timer); resolveReady(value); };
    server.once('error', () => { clearTimeout(timer); reject(Error('owned Rust could not start')); });
    server.once('exit', () => { clearTimeout(timer); reject(Error('owned Rust exited before readiness')); });
    server.stdout.on('data', bytes => {
      output += bytes.toString();
      if (output.length >= 65536) { clearTimeout(timer); reject(Error('unexpected startup output size')); return; }
      const entry = output.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9._-]+)/);
      if (entry) { ready({ backend: `http://127.0.0.1:${entry[1]}`, token: entry[2] }); output = ''; }
    });
  });
  const health = await fetch(backend + '/api/health', {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  assert(health.ok, 'owned Rust health check failed');
  console.log(JSON.stringify({ action: 'ready', backend, pid: server.pid, health: health.status }));
  const sequenceArgs = [fileURLToPath(new URL('./reader-sequence.mjs', import.meta.url)),
    '--root', config.root, '--direction', config.direction, '--backend', backend,
    ...(config.noAnchors ? ['--no-anchors'] : [])];
  child = spawn(process.execPath, sequenceArgs, { cwd: defaultRoot, windowsHide: true,
    stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, YEJIAN_TEST_TOKEN: token,
      YEJIAN_SEQUENCE_BACKEND: backend, YEJIAN_SEQUENCE_ROOT: config.root,
      YEJIAN_SEQUENCE_OWNER: String(process.pid) } });
  const timeout = setTimeout(() => child.kill(), 60000);
  let code, signal;
  try { [code, signal] = await once(child, 'close'); } finally { clearTimeout(timeout); }
  console.log(JSON.stringify({ action: 'sequence-exit', code, signal }));
  process.exitCode = interrupted ? 130 : code ?? 1;
} catch {
  // Credential-bearing startup output stays in memory, even on failure.
  console.error('Owned synthetic run failed (startup/health/child); no startup credentials logged.');
  process.exitCode = interrupted ? 130 : 1;
} finally {
  if (server.exitCode === null && server.signalCode === null) server.kill();
  await serverClosed.catch(() => {});
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  console.log(JSON.stringify({ action: 'released', pid: server.pid, dataRetained: data }));
}
