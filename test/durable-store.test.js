'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PersistentStore, StorageConflict, snapshotInstance, restoreInstance, extractRemoteSessionId, safeRelative, encryptionKey } = require('../durable-store');

function paths(root, id = 'a'.repeat(20)) {
  const instanceRoot = path.join(root, 'instances', id);
  const dirs = { instanceRoot, authDir: path.join(instanceRoot, 'auth'), runtimeDir: path.join(instanceRoot, 'runtime'), cwd: path.join(instanceRoot, 'runtime'), id };
  for (const dir of [dirs.authDir, dirs.runtimeDir, path.join(dirs.runtimeDir, 'bot')]) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}

test('explicit no-database mode permits encrypted local storage on a dyno', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-local-dyno-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = { DYNO: process.env.DYNO, REQUIRE_PERSISTENT_STORAGE: process.env.REQUIRE_PERSISTENT_STORAGE, DATABASE_URL: process.env.DATABASE_URL };
  process.env.DYNO = 'true'; process.env.REQUIRE_PERSISTENT_STORAGE = 'false'; delete process.env.DATABASE_URL;
  try {
    const store = new PersistentStore({ dataDir: root });
    assert.equal(store.required, false); assert.equal(store.backend, 'local');
    await store.init(); assert.equal(store.ready, true);
    await store.put('state', { mode: 'local' }); await store.close();
  } finally {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test('encrypted local store survives a new instance and contains no plaintext credentials', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-store-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new PersistentStore({ dataDir: root, backend: 'local' }); await store.init();
  const revision = await store.put('instance:test', { credentials: 'fixture-secret', phone: '254700000000' });
  assert.equal(revision, 1); await assert.rejects(store.put('instance:test', {}, 0), StorageConflict);
  await store.close(); assert.ok(!fs.readFileSync(store.localFile, 'utf8').includes('fixture-secret'));
  const next = new PersistentStore({ dataDir: root, backend: 'local' }); await next.init();
  assert.deepEqual((await next.get('instance:test')).value, { credentials: 'fixture-secret', phone: '254700000000' });
  assert.equal(await next.put('instance:test', { ok: true }, revision), 2); await next.delete('instance:test'); assert.equal((await next.get('instance:test')).revision, 0); await next.close();
});

test('stable supplied encryption key decrypts durable backups; different keys do not', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-key-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new PersistentStore({ dataDir: root, backend: 'local', encryptionKey: 'stable-test-key' }); await store.init(); await store.put('state', { sessions: [1] }); await store.close();
  const wrong = new PersistentStore({ dataDir: root, backend: 'local', encryptionKey: 'wrong-key' }); await wrong.init(); await assert.rejects(wrong.get('state'), /Unsupported state|unable to authenticate|bad decrypt/); await wrong.close();
  const correct = new PersistentStore({ dataDir: root, backend: 'local', encryptionKey: 'stable-test-key' }); await correct.init(); assert.deepEqual((await correct.get('state')).value, { sessions: [1] }); await correct.close();
  assert.equal(encryptionKey({ encryptionKey: 'stable-test-key' }).length, 32);
});

test('snapshot and restore preserve independent auth/runtime/env and skip immutable bot code', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-snapshot-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = paths(root); const target = path.join(dirs.authDir, 'nested', 'creds.json');
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, '{"key":"private"}');
  fs.writeFileSync(path.join(dirs.runtimeDir, 'data.json'), '{"commands":"own-state"}');
  fs.writeFileSync(path.join(dirs.runtimeDir, 'bot', 'database.js'), 'shared-source');
  fs.writeFileSync(path.join(dirs.cwd, '.env'), 'SESSION_ID=my-own-handle\nOWNER_NUMBER=255\n');
  const snapshot = snapshotInstance(dirs);
  assert.equal(snapshot.remoteSessionId, 'my-own-handle'); assert.ok(snapshot.files['auth/nested/creds.json']); assert.ok(snapshot.files['runtime/data.json']); assert.ok(!snapshot.files['runtime/bot/database.js']);
  fs.rmSync(path.join(root, 'instances'), { recursive: true, force: true });
  const fresh = paths(root); assert.equal(restoreInstance(snapshot, fresh), 3);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"key":"private"}'); assert.equal(fs.readFileSync(path.join(fresh.runtimeDir, 'data.json'), 'utf8'), '{"commands":"own-state"}'); assert.equal(extractRemoteSessionId(fs.readFileSync(path.join(fresh.cwd, '.env'), 'utf8')), 'my-own-handle');
  assert.ok(!fs.existsSync(path.join(fresh.runtimeDir, 'bot', 'database.js')));
});

test('backup traversal, symlinks and missing parent directory paths are rejected safely', () => {
  assert.throws(() => safeRelative('../../outside'), /Unsafe/); assert.throws(() => safeRelative('/absolute'), /Unsafe/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-paths-')); try {
    const dirs = paths(root); fs.writeFileSync(path.join(root, 'secret'), 'nope'); fs.symlinkSync(root, path.join(dirs.runtimeDir, 'link'));
    const snapshot = snapshotInstance(dirs); assert.ok(!Object.keys(snapshot.files).some(name => name.includes('link/')));
    assert.throws(() => restoreInstance({ files: { '../../escape': { data: '' } } }, dirs), /Unsafe/);
    assert.equal(extractRemoteSessionId('SESSION_ID="own"\nSESSION_ID=last\n'), 'last');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('durable store hook records successful child writes without creating remote sessions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-hook-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.CODE_BREAKER_CREDENTIAL_ROOT = root; process.env.CODE_BREAKER_SUPERVISOR_PORT = '1'; process.env.BOT_PROCESS_ID = 'a'.repeat(20); process.env.CODE_BREAKER_CREDENTIAL_TOKEN = 'test';
  const preflight = require('../auth-preflight');
  fs.writeFileSync(path.join(root, 'nested', 'creds.json'), '{}'); assert.equal(preflight.hookStatus().successfulChanges, 0);
  await preflight.ensure(path.join(root, 'async', 'creds.json')); await fs.promises.writeFile(path.join(root, 'async', 'creds.json'), '{}');
  assert.ok(preflight.hookStatus().enabled); preflight.flushChanges();
  for (const key of ['CODE_BREAKER_CREDENTIAL_ROOT', 'CODE_BREAKER_SUPERVISOR_PORT', 'BOT_PROCESS_ID', 'CODE_BREAKER_CREDENTIAL_TOKEN']) delete process.env[key];
});
