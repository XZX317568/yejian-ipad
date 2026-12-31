import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export function options(argv, runner = false) {
  assert(!argv.includes('--expect-gap'), '--expect-gap is forbidden: strict equality is required');
  const result = { root: defaultRoot, direction: 'both', noAnchors: false, backend: null, backendExe: null };
  const values = new Map([['--root', 'root'], ['--direction', 'direction'],
    [runner ? '--backend-exe' : '--backend', runner ? 'backendExe' : 'backend']]);
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    assert(!seen.has(arg), 'duplicate option');
    seen.add(arg);
    if (arg === '--no-anchors') { result.noAnchors = true; continue; }
    const key = values.get(arg);
    assert(key, 'unknown option');
    assert(argv[i + 1] && !argv[i + 1].startsWith('--'), 'option requires a value');
    result[key] = argv[++i];
  }
  assert(['both', 'ltr', 'webtoon'].includes(result.direction), 'direction must be both, ltr or webtoon');
  result.root = resolve(result.root);
  if (runner) assert(result.backendExe, '--backend-exe is required; reuse an existing binary');
  return result;
}

// Mode, not chapter, determines identity. All operations within a mode share it.
export function identity(mode) {
  assert(['ltr', 'webtoon'].includes(mode), 'invalid mode identity');
  const source = 'S', manga = `M-${mode}`;
  return { source, manga, workKey: `${source}::${manga}` };
}

export function statePath({ source, manga }) {
  return '/api/online/works/state?' + new URLSearchParams({ source_id: source, manga_key: manga });
}

export function assertOwnedBackend(backend, root, env) {
  const target = new URL(backend);
  assert(target.protocol === 'http:' && target.hostname === '127.0.0.1' && target.port &&
    target.pathname === '/' && !target.search && !target.hash && !target.username && !target.password,
  '--backend must be a credential-free IPv4 loopback origin');
  assert(backend === env.YEJIAN_SEQUENCE_BACKEND && root === env.YEJIAN_SEQUENCE_ROOT &&
    env.YEJIAN_TEST_TOKEN && env.YEJIAN_SEQUENCE_OWNER === String(process.ppid),
  '--backend is only allowed as a child of run-sequence.mjs; ordinary servers are forbidden');
}
