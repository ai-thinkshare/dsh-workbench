// Integration tests for the RPC path whitelist wiring (index.js apply()).
// Applies the plugin against a mock ctx, captures the registered HTTP route,
// and drives it with fake req/res — no real dsh process needed.
// Run: npm test  (or: node test/rpc-guard.integration.test.mjs)
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { apply } from '../index.js';

assert.notEqual(process.env.DSH_WORKBENCH_UNRESTRICTED, '1', 'unrestricted mode must be off for these tests');

// Two allowed roots: one workspace, one session cwd.
const wsRoot = mkdtempSync(join(tmpdir(), 'wb-guard-ws-'));
const sessRoot = mkdtempSync(join(tmpdir(), 'wb-guard-sess-'));
writeFileSync(join(wsRoot, 'a.txt'), 'WS-CONTENT');
writeFileSync(join(sessRoot, 'b.txt'), 'SESS-CONTENT');

let route = null;
const ctx = {
  get(name) {
    if (name === 'workspaceRegistry') return { list: () => [{ id: 'w1', path: wsRoot, title: 'ws' }] };
    if (name === 'sessionPersistence') return { list: async () => [{ id: 's1', cwd: sessRoot }] };
    return undefined;
  },
  fs: {
    resolve: async (p) => p,
    readText: async (p) => 'CONTENT:' + p,
    listDir: async (p) => [{ name: 'x', path: p + '/x', dir: false }],
    fileUrl: (p) => 'file://' + p,
    readBytes: async () => new Uint8Array([1, 2, 3]),
  },
  webServer: { register(r) { route = r; return () => {}; } },
};

const dispose = apply(ctx);
try {
  assert.ok(route && route.path === '/workbench/rpc', 'route must be registered');

  const call = async (method, args) => {
    const src = [Buffer.from(JSON.stringify({ method, args }))];
    const req = { async *[Symbol.asyncIterator]() { yield* src; } };
    const res = { statusCode: 0, setHeader() {}, end(b) { res.body = JSON.parse(b); } };
    await route.handler(req, res);
    return res.body;
  };

  // --- allowed -------------------------------------------------------------
  const inWs = await call('wb/read-file', { path: join(wsRoot, 'a.txt') });
  assert.ok(!inWs.error, 'read inside workspace root must pass, got ' + JSON.stringify(inWs));

  const inSess = await call('wb/read-file', { path: join(sessRoot, 'b.txt') });
  assert.ok(!inSess.error, 'read inside session cwd must pass');

  const travIn = await call('wb/read-file', { path: join(wsRoot, '..', basename(sessRoot), 'b.txt') });
  assert.ok(!travIn.error, 'traversal that normalizes INTO an allowed root must pass');

  // --- denied --------------------------------------------------------------
  const denied = await call('wb/read-file', { path: '/etc/passwd' });
  assert.ok(denied.error && denied.error.includes('\u5df2\u62d2\u7edd'), 'outside read must be denied: ' + JSON.stringify(denied));

  const esc = await call('wb/read-file', { path: wsRoot + '/../../etc/passwd' });
  assert.ok(esc.error, 'traversal escaping the root must be denied');

  const d2 = await call('wb/list-dir', { path: '/etc' });
  assert.ok(d2.error, 'list-dir outside roots must be denied');

  const d3 = await call('wb/read-asset', { path: '/etc/hosts' });
  assert.ok(d3.error, 'read-asset outside roots must be denied');

  const u = await call('wb/file-url', { path: '/etc/passwd' });
  assert.equal(u.url, null, 'file-url outside roots must return null url');
  assert.equal(u.error, undefined, 'file-url denial stays silent (matches its error convention)');

  // root directory itself (workspace tree root load) stays allowed
  const rootList = await call('wb/list-dir', { path: wsRoot });
  assert.ok(!rootList.error, 'listing the workspace root itself must pass');

  console.log('rpc-guard integration: all assertions passed');
} finally {
  try { dispose(); } catch (e) { /* ignore */ }
  rmSync(wsRoot, { recursive: true, force: true });
  rmSync(sessRoot, { recursive: true, force: true });
}
