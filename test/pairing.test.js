'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PairingManager, createApp, boundedDiagnostic } = require('../server');

const entry = path.join(__dirname, 'fake-bot.js');
const managers = new Set();
function scenario(root, value = {}) { const file = path.join(root, 'scenario.json'); fs.writeFileSync(file, JSON.stringify({ code: 'ABCD-EFGH', keepAlive: true, ...value })); return file; }
function managerAt(root, options = {}) {
  if (!fs.existsSync(path.join(root, 'scenario.json'))) scenario(root);
  const manager = new PairingManager({ cwd: root, entry, dataDir: path.join(root, 'data'), autoResume: false, startTimeoutMs: 2000, codeTtlMs: 5000, firstBotPort: 19001, ...options });
  manager.scenarioFile = path.join(root, 'scenario.json'); manager.testRoot = root; managers.add(manager); return manager;
}
async function setup(value = {}, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-test-')); scenario(root, value);
  const manager = managerAt(root, options); await manager.init(); return manager;
}
async function waitFor(predicate, message = 'condition', timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  const states = [...managers].flatMap(m => [...m.sessions.values()].map(s => ({ state: s.state, error: s.error, logs: s.logLines, events: events(m) })));
  assert.fail(`Timed out waiting for ${message}: ${JSON.stringify(states)}`);
}
function waitState(manager, id, state, timeout) { return waitFor(() => manager.status(id)?.state === state, `${state} (got ${manager.status(id)?.state})`, timeout).then(() => manager.status(id)); }
function events(manager) { const file = path.join(manager.testRoot, 'fake-processes.jsonl'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; }
function started(manager, id) { return events(manager).filter(item => item.event === 'started' && item.instanceId === id).at(-1); }
async function waitNoChildren(manager) { await waitFor(() => ![...manager.sessions.values()].some(s => s.child), 'children stopped'); }
async function closeServer(server) { if (server?.listening) await new Promise(resolve => server.close(resolve)); }
test.after(async () => {
  for (const manager of managers) await manager.shutdown();
  for (const manager of managers) for (const item of events(manager)) if (item.event === 'started') { try { process.kill(item.pid, 'SIGKILL'); } catch {} }
  for (const root of new Set([...managers].map(manager => manager.testRoot))) fs.rmSync(root, { recursive: true, force: true });
});

test('bundled bot provisioning copies the real App-State command tree without a missing root app-state path', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-provision-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(__dirname, '..');
  const manager = new PairingManager({ cwd: source, dataDir: path.join(root, 'data'), autoResume: false, requiredStorage: false });
  const paths = manager.instancePaths('0123456789abcdef0123');
  const session = { id: '0123456789abcdef0123', ...paths };
  manager.provision(session);
  assert.ok(fs.existsSync(path.join(session.cwd, 'bot', 'commands', 'App-State', 'app-state.js')));
  assert.ok(fs.existsSync(path.join(session.cwd, 'bot', 'index.js')));
  assert.equal(fs.existsSync(path.join(session.cwd, 'bot', 'app-state')), false);
});

test('CODE_BREAKER runtime settings map to the bundled bot compatibility settings', async () => {
  const manager = await setup();
  const session = manager.pair('254700000000').session;
  await waitFor(() => Boolean(started(manager, session.id)), 'bot process with mapped runtime settings');
  const processInfo = started(manager, session.id);
  assert.equal(path.basename(processInfo.databaseFile), 'code-breaker.db');
  assert.equal(path.basename(processInfo.databaseBackupFile), 'code-breaker.db.backup');
  for (const [currentName, legacyName, configuredName, legacyConfiguredName, fallback] of [
    ['rssWarnMb', 'legacyRssWarnMb', 'CODE_BREAKER_RSS_WARN_MB', 'JUNE_RSS_WARN_MB', '350'],
    ['maxStoredChats', 'legacyMaxStoredChats', 'CODE_BREAKER_MAX_STORED_CHATS', 'JUNE_MAX_STORED_CHATS', '150'],
    ['maxMediaMb', 'legacyMaxMediaMb', 'CODE_BREAKER_MAX_MEDIA_MB', 'JUNE_MAX_MEDIA_MB', '48'],
    ['hotReload', 'legacyHotReload', 'CODE_BREAKER_HOT_RELOAD', 'JUNE_HOT_RELOAD', 'false'],
  ]) {
    const expected = process.env[configuredName] || process.env[legacyConfiguredName] || fallback;
    assert.equal(processInfo.runtimeConfig[currentName], expected);
    assert.equal(processInfo.runtimeConfig[legacyName], expected);
  }
});

test('actual WhatsApp code is displayed only for its own instance; logs are redacted', async () => {
  const manager = await setup({ writeNestedCredentials: true });
  const result = manager.pair('254700000001'); assert.equal(result.status, 202);
  const session = await waitState(manager, result.session.id, 'waiting'); assert.equal(session.code, 'ABCD-EFGH');
  assert.ok(session.expiresAt > Date.now());
  const logs = session.logLines.map(line => line.message).join('\n'); assert.ok(!logs.includes('ABCD-EFGH')); assert.ok(!logs.includes('254700000001'));
  assert.ok(fs.existsSync(path.join(session.authDir, 'nested', 'creds', 'key.json')));
  assert.equal(manager.dashboard().counts.pairing, 1); assert.ok(!JSON.stringify(manager.dashboard()).includes('ABCD-EFGH'));
  await manager.flushCredentials(session, 'test'); assert.ok(session.credentialsSavedAt);
});

test('three devices using the same phone have unique auth, runtime, ports, processes and remote handles', async () => {
  const manager = await setup({ connected: true, writeNestedCredentials: true, remoteHandlePrefix: 'fixture-device' });
  const sessions = [manager.pair('254700000001').session, manager.pair('254700000001').session, manager.pair('254700000001').session];
  for (const session of sessions) await waitState(manager, session.id, 'connected');
  assert.equal(new Set(sessions.map(s => s.id)).size, 3);
  assert.equal(new Set(sessions.map(s => s.authDir)).size, 3); assert.equal(new Set(sessions.map(s => s.cwd)).size, 3); assert.equal(new Set(sessions.map(s => s.botPort)).size, 3);
  assert.equal(manager.dashboard().botProcesses, 3);
  const rows = sessions.map(s => started(manager, s.id)); assert.equal(rows.length, 3); assert.equal(new Set(rows.map(row => row.pid)).size, 3);
  assert.ok(rows.every(row => !row.remoteSessionProvided)); assert.ok(rows.every(row => row.home.startsWith(path.join(manager.dataDir, 'instances'))));
  assert.equal(JSON.parse(fs.readFileSync(path.join(sessions[1].cwd, 'runtime-data', 'commands-state.json'))).owner, sessions[1].id);
  assert.equal(manager.pair('254700000001').status, 503);
  // Kill only device 1. Its connection lifecycle is isolated from devices 2 and 3.
  process.kill(rows[0].pid, 'SIGKILL'); await waitState(manager, sessions[0].id, 'offline');
  assert.equal(sessions[1].state, 'connected'); assert.equal(sessions[2].state, 'connected'); assert.ok(sessions[1].child); assert.ok(sessions[2].child);
});

test('retry idempotency avoids network-duplicate instances, but new requests create independent devices', async () => {
  const manager = await setup(); const first = manager.pair('254700000002', { idempotencyKey: 'retry-123' }); const same = manager.pair('254700000002', { idempotencyKey: 'retry-123' });
  assert.equal(first.session.id, same.session.id); assert.equal(same.status, 200);
  const second = manager.pair('254700000002'); assert.notEqual(second.session.id, first.session.id);
  await waitState(manager, first.session.id, 'waiting'); assert.equal(events(manager).filter(e => e.event === 'started').length, 2);
});

test('rate-overlimit stops and cools down only its affected device', async () => {
  const manager = await setup({ output: 'rate-overlimit' }); const bad = manager.pair('254700000003').session; await waitState(manager, bad.id, 'rate_limited');
  assert.match(bad.error, /rate-overlimit/); assert.equal(bad.code, null); assert.ok(bad.retryAt > Date.now());
  const retry = manager.pair(bad.number, { instanceId: bad.id }); assert.equal(retry.status, 429); assert.ok(retry.retryAt > Date.now());
  fs.writeFileSync(manager.scenarioFile, JSON.stringify({ code: 'IJKL-MNOP', keepAlive: true }));
  assert.equal(manager.pair('254700000003').status, 202);
  const good = manager.pair('254700000003').session; await waitState(manager, good.id, 'waiting'); assert.equal(good.code, 'IJKL-MNOP');
  assert.equal(bad.state, 'rate_limited'); assert.equal(manager.dashboard().counts.rateLimited, 1); assert.equal(manager.dashboard().counts.pairing, 2);
});

test('all-three-failed and credentials ENOENT errors are surfaced honestly', async () => {
  const manager = await setup({ output: 'All three pairing requests failed\nCredentials save failed: ENOENT, no such file or directory', exit: 1, keepAlive: false });
  const session = manager.pair('254700000004').session; await waitState(manager, session.id, 'failed');
  assert.match(session.error, /All three pairing requests failed/); assert.equal(session.code, null); assert.equal(session.connectedAt, null); assert.equal(manager.dashboard().counts.connected, 0);
});

test('code expiry stops only the waiting device', async () => {
  const manager = await setup({}, { codeTtlMs: 10000 }); const session = manager.pair('254700000005').session; const other = manager.pair('254700000005').session; await waitState(manager, other.id, 'waiting');
  await waitState(manager, session.id, 'waiting'); session.expiresAt = Date.now() - 1; manager.expired(session);
  await waitState(manager, session.id, 'expired');
  assert.equal(session.code, null); assert.equal(other.state, 'waiting'); await waitFor(() => !session.child, 'expired child stopped');
});

test('startup timeout never fabricates a code', async () => {
  const manager = await setup({ code: null }, { startTimeoutMs: 80 }); const session = manager.pair('254700000006').session;
  await waitState(manager, session.id, 'failed'); assert.match(session.error, /No real WhatsApp pairing code/); assert.equal(session.code, null);
});

test('durable encrypted recovery restores each device independently after data loss and supervisor restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-recovery-')); scenario(root, { connected: true, writeNestedCredentials: true, remoteHandlePrefix: 'own-device' });
  let manager = managerAt(root); await manager.init();
  const sessions = [manager.pair('254700000007').session, manager.pair('254700000007').session];
  for (const session of sessions) { await waitState(manager, session.id, 'connected'); await manager.flushCredentials(session, 'test'); }
  await manager.metadataSaveQueue;
  const handles = sessions.map(s => s.remoteSessionId); assert.ok(handles[0] && handles[1]); assert.notEqual(handles[0], handles[1]);
  const raw = fs.readFileSync(path.join(root, 'data', 'durable-store.json'), 'utf8'); assert.ok(!raw.includes('254700000007')); assert.ok(!raw.includes('fixture:true'));
  await manager.shutdown(); managers.delete(manager);
  fs.rmSync(path.join(root, 'data', 'instances'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'data', 'pairing'), { recursive: true, force: true });
  manager = managerAt(root, { autoResume: true }); await manager.init();
  for (const old of sessions) { const restored = manager.status(old.id); assert.equal(restored.state, 'offline'); assert.ok(!fs.existsSync(path.join(restored.authDir, 'nested', 'creds', 'key.json'))); }
  manager.autoResume = true;
  const resumed = await manager.resume(); assert.equal(resumed.length, 2);
  for (const session of resumed) {
    await waitFor(() => Boolean(started(manager, session.id)), 'recovered device process');
    const durable = (await manager.store.get(`instance:${session.id}`)).value;
    assert.ok(durable.files['auth/nested/creds/key.json']);
    assert.equal(JSON.parse(Buffer.from(durable.files['auth/nested/creds/key.json'].data, 'base64')).instanceId, session.id);
    assert.ok(session.remoteSessionId.startsWith('own-device'));
    assert.equal(session.remoteSessionId, handles[sessions.findIndex(s => s.id === session.id)]);
  }
});

test('production storage requirement fails visibly instead of silently using ephemeral disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-nostore-')); scenario(root);
  const manager = managerAt(root, { storageBackend: 'unavailable', requiredStorage: true }); await manager.init();
  assert.equal(manager.storeReady, false); assert.match(manager.store.error, /Persistent credential storage/);
  assert.equal(manager.pair('254700000008').status, 503); assert.equal(events(manager).length, 0); assert.equal(manager.dashboard().persistence, 'error');
  await manager.shutdown();
});

test('durable backup failure is exposed without claiming credentials are saved', async () => {
  const manager = await setup({ writeNestedCredentials: true });
  const original = manager.store.put.bind(manager.store);
  manager.store.put = async (key, value, revision) => key.startsWith('instance:') ? Promise.reject(Object.assign(new Error('database offline'), { code: 'ECONNRESET' })) : original(key, value, revision);
  const session = manager.pair('254700000009').session; await waitState(manager, session.id, 'waiting'); await manager.flushCredentials(session, 'test');
  assert.match(session.credentialsError, /Durable credential backup failed/); assert.equal(session.credentialsSavedAt, null); assert.equal(manager.store.status, 'ready');
});

test('HTTP pairing API and additive independent instance management endpoints', async () => {
  const manager = await setup(); const server = createApp(manager); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const html = await (await fetch(base + '/')).text(); assert.match(html, /𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ/); assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await fetch(base + '/api/pair', { method: 'POST', body: '{broken' })).status, 400);
    assert.equal((await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '07123' }) })).status, 400);
    const response = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '+254700000010' }) }); assert.equal(response.status, 202);
    const { id } = await response.json(); await waitState(manager, id, 'waiting');
    const other = await (await fetch(base + '/api/instances', { method: 'POST', body: JSON.stringify({ number: '254700000010' }) })).json(); assert.notEqual(other.id, id);
    const status = await (await fetch(base + '/api/session/' + id)).json(); assert.equal(status.code, 'ABCD-EFGH'); assert.ok(Array.isArray(status.diagnostics));
    const stopped = await fetch(base + '/api/instances/' + id + '/stop', { method: 'POST' }); assert.equal(stopped.status, 200); assert.equal((await stopped.json()).state, 'offline');
    const reconnected = await fetch(base + '/api/instances/' + id + '/reconnect', { method: 'POST' }); assert.equal(reconnected.status, 202);
    const dashboard = await (await fetch(base + '/api/dashboard')).json(); assert.equal(dashboard.botProcesses, 2); assert.ok(!JSON.stringify(dashboard.sessions).includes('ABCD-EFGH'));
    assert.equal((await fetch(base + '/api/internal/credentials/' + id, { method: 'POST' })).status, 403);
    const deleted = await fetch(base + '/api/instances/' + other.id, { method: 'DELETE' }); assert.equal(deleted.status, 200); assert.equal(manager.status(other.id), undefined);
    assert.equal((await fetch(base + '/api/session/' + 'a'.repeat(20))).status, 404);
  } finally { await closeServer(server); }
});

test('HTTP 429 includes Retry-After, hides secrets and the dashboard code remains private', async () => {
  const manager = await setup({ output: 'rate-overlimit\nsecret: should-not-appear\nSESSION_ID=not-for-browser' }); const server = createApp(manager); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await (await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '254700000011' }) })).json(); await waitState(manager, initial.id, 'rate_limited');
    const response = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ instanceId: initial.id }) }); assert.equal(response.status, 429); assert.ok(Number(response.headers.get('retry-after')) >= 60);
    const body = await response.text(); assert.match(body, /rate-overlimit/); assert.ok(!body.includes('not-for-browser')); assert.ok(!body.includes('should-not-appear'));
    const diagnostics = await (await fetch(base + '/api/session/' + initial.id)).json(); assert.ok(!diagnostics.diagnostics.join('\n').includes('not-for-browser'));
    assert.ok(!JSON.stringify(manager.dashboard()).includes('254700000011'));
  } finally { await closeServer(server); }
});

test('diagnostics redaction preserves no codes or remote handles', () => {
  const value = boundedDiagnostic('Pairing code ABCD-EFGH number 254700000001 SESSION_ID=secret-value'); assert.ok(!value.includes('ABCD-EFGH')); assert.ok(!value.includes('254700000001')); assert.ok(!value.includes('secret-value'));
});
