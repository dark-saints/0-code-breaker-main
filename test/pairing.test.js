'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PairingManager, createApp, boundedDiagnostic } = require('../server');

const entry = path.join(__dirname, 'fake-bot.js');
const managers = new Set();
function setup(scenario = {}, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-test-'));
  const scenarioFile = path.join(root, 'scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({ code: 'ABCD-EFGH', keepAlive: true, ...scenario }));
  const manager = new PairingManager({ cwd: path.join(__dirname, '..'), entry, dataDir: path.join(root, 'data'), autoResume: false, startTimeoutMs: 1000, codeTtlMs: 5000, ...options });
  manager.scenarioFile = scenarioFile;
  manager.testRoot = root;
  managers.add(manager);
  return manager;
}
async function waitState(manager, id, state, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const session = manager.status(id);
    if (session?.state === state) return session;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail(`Timed out waiting for ${state}: ${JSON.stringify(manager.status(id)?.state)}`);
}
function events(manager) {
  const filename = path.join(manager.testRoot, 'fake-processes.jsonl');
  return fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
async function waitNoChildren(manager) {
  const deadline = Date.now() + 3000;
  while ([...manager.sessions.values()].some(session => session.child) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal([...manager.sessions.values()].filter(session => session.child).length, 0);
}
async function closeServer(server) { if (server?.listening) await new Promise(resolve => server.close(resolve)); }
test.after(async () => {
  const roots = new Set();
  for (const manager of managers) {
    manager.shutdown();
    if (manager.testRoot) roots.add(manager.testRoot);
  }
  const deadline = Date.now() + 3000;
  while ([...managers].some(manager => [...manager.sessions.values()].some(session => session.child)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  for (const manager of managers) for (const process of events(manager)) {
    if (process.event !== 'started') continue;
    try { globalThis.process.kill(process.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  }
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('extracts the actual code, not a fabricated one, redacts diagnostics and prevents duplicates', async () => {
  const manager = setup();
  const result = manager.pair('254700000001');
  assert.equal(result.status, 202);
  const session = await waitState(manager, result.session.id, 'waiting');
  assert.equal(session.code, 'ABCD-EFGH');
  assert.ok(session.expiresAt > Date.now());
  assert.equal(manager.pair('254700000001').status, 409);
  assert.equal(manager.pair('254700000001').session.id, session.id);
  assert.equal(events(manager).filter(item => item.event === 'started').length, 1);
  const logs = session.logLines.map(item => item.message).join('\n');
  assert.ok(!logs.includes('ABCD-EFGH'));
  assert.ok(!logs.includes('254700000001'));
  assert.ok(fs.statSync(session.authDir).isDirectory());
  fs.writeFileSync(path.join(session.authDir, 'nested', 'nonexistent', 'parent', 'creds.json'), '{}', { mode: 0o600 });
  assert.ok(fs.existsSync(path.join(session.authDir, 'nested', 'nonexistent', 'parent', 'creds.json')));
  assert.equal(manager.dashboard().counts.pairing, 1);
  assert.ok(!JSON.stringify(manager.dashboard()).includes('ABCD-EFGH'));
});

test('rate-overlimit enters a real cooldown and rejects every repeated request', async () => {
  let now = Date.now();
  const manager = setup({ output: 'Pairing code request failed: rate-overlimit' }, { now: () => now });
  const result = manager.pair('254700000002');
  const session = await waitState(manager, result.session.id, 'rate_limited');
  assert.match(session.error, /rate-overlimit/);
  assert.equal(session.code, null);
  const duplicate = manager.pair('254700000002');
  const different = manager.pair('254700000003');
  assert.equal(duplicate.status, 429);
  assert.equal(different.status, 429);
  assert.ok(duplicate.retryAt > now);
  assert.equal(events(manager).filter(item => item.event === 'started').length, 1);
  assert.equal(manager.dashboard().counts.rateLimited, 1);
  now = duplicate.retryAt + 1;
  await waitNoChildren(manager);
  fs.writeFileSync(path.join(manager.testRoot, 'scenario.json'), JSON.stringify({ code: 'IJKL-MNOP', keepAlive: true }));
  const retry = manager.pair('254700000004');
  assert.equal(retry.status, 202);
  const next = await waitState(manager, retry.session.id, 'waiting');
  assert.equal(next.code, 'IJKL-MNOP');
});

test('surfaces all-three-failed errors and never reports a connection', async () => {
  const manager = setup({ output: 'All three pairing requests failed', exit: 1, keepAlive: false });
  const session = manager.status(manager.pair('254700000005').session.id);
  await waitState(manager, session.id, 'failed');
  assert.match(session.error, /All three pairing requests failed/);
  assert.equal(session.code, null);
  assert.equal(session.connectedAt, null);
  assert.equal(manager.dashboard().counts.connected, 0);
  assert.equal(manager.dashboard().counts.failed, 1);
});

test('surfaces credentials ENOENT errors explicitly when a write fails', async () => {
  const manager = setup({ output: 'Credentials save failed: ENOENT, no such file or directory', exit: 1, keepAlive: false });
  const session = manager.status(manager.pair('254700000006').session.id);
  await waitState(manager, session.id, 'failed');
  assert.match(session.error, /Credentials save failed: ENOENT/);
  assert.equal(session.state, 'failed');
});

test('successful authentication persists credentials and restart metadata is not active', async () => {
  const manager = setup({ connected: true, writeNestedCredentials: true });
  const session = manager.status(manager.pair('254700000007').session.id);
  await waitState(manager, session.id, 'connected');
  assert.equal(session.code, null);
  assert.ok(session.connectedAt);
  const marker = path.join(manager.testRoot, 'nested-credentials-written');
  const credentialFile = fs.readFileSync(marker, 'utf8');
  assert.ok(fs.existsSync(credentialFile));
  assert.ok(fs.statSync(credentialFile).size > 0);
  const restarted = new PairingManager({ cwd: path.join(__dirname, '..'), entry, dataDir: path.join(manager.testRoot, 'data'), autoResume: false });
  restarted.testRoot = manager.testRoot;
  managers.add(restarted);
  assert.equal(restarted.status(session.id).state, 'offline');
  assert.equal(restarted.dashboard().counts.connected, 0);
  assert.equal(restarted.dashboard().counts.disconnected, 1);
});

test('restart preserves rate-limit cooldown without spawning another process', async () => {
  let now = Date.now();
  const manager = setup({ output: 'rate-overlimit' }, { now: () => now });
  const session = manager.status(manager.pair('254700000008').session.id);
  await waitState(manager, session.id, 'rate_limited');
  const before = events(manager).filter(item => item.event === 'started').length;
  const restarted = new PairingManager({ cwd: path.join(__dirname, '..'), entry, dataDir: path.join(manager.testRoot, 'data'), autoResume: false, now: () => now });
  restarted.testRoot = manager.testRoot;
  managers.add(restarted);
  assert.equal(restarted.pair('254700000009').status, 429);
  assert.equal(events(manager).filter(item => item.event === 'started').length, before);
  now = session.retryAt + 1;
  assert.equal(restarted.cooldownError(), null);
});

test('code expires and the waiting child process is stopped', async () => {
  const manager = setup({}, { codeTtlMs: 60 });
  const session = manager.status(manager.pair('254700000010').session.id);
  await waitState(manager, session.id, 'waiting');
  await waitState(manager, session.id, 'expired');
  assert.equal(session.code, null);
  assert.match(session.error, /expired/);
  assert.equal(manager.dashboard().counts.expired, 1);
  const deadline = Date.now() + 2000;
  while (events(manager).every(item => item.event !== 'terminated') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(events(manager).some(item => item.event === 'terminated'));
});

test('restarts restore the saved .env remote session and reconnect once', async () => {
  const manager = setup({ connected: true });
  const session = manager.status(manager.pair('254700000015').session.id);
  await waitState(manager, session.id, 'connected');
  manager.shutdown();
  await waitNoChildren(manager);
  fs.writeFileSync(path.join(manager.testRoot, '.env'), 'SESSION_ID=fixture-saved-session\n', { mode: 0o600 });
  const restarted = new PairingManager({ cwd: manager.testRoot, entry, dataDir: path.join(manager.testRoot, 'data'), autoResume: true });
  restarted.testRoot = manager.testRoot;
  restarted.scenarioFile = manager.scenarioFile;
  managers.add(restarted);
  const resumed = await restarted.resume();
  assert.equal(resumed.id, session.id);
  assert.equal(await restarted.resume(), null);
  await waitState(restarted, session.id, 'connected');
  assert.equal(restarted.dashboard().botProcesses, 1);
  assert.ok(events(manager).filter(item => item.event === 'started' && item.remoteSessionProvided).length >= 1);
});

test('startup timeout reports no code and stops the child', async () => {
  const manager = setup({ code: null }, { startTimeoutMs: 50 });
  const session = manager.status(manager.pair('254700000011').session.id);
  await waitState(manager, session.id, 'failed');
  assert.match(session.error, /No real WhatsApp pairing code/);
  assert.equal(session.code, null);
});

test('HTTP pairing API returns real session code, diagnostics and correct counts', async () => {
  const manager = setup();
  const server = createApp(manager);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/')).status, 200);
    assert.match(await (await fetch(base + '/')).text(), /𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ/);
    assert.equal((await fetch(base + '/health')).status, 200);
    const bad = await fetch(base + '/api/pair', { method: 'POST', body: '{broken' });
    assert.equal(bad.status, 400);
    const invalid = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '07123' }) });
    assert.equal(invalid.status, 400);
    const response = await fetch(base + '/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ number: '+254700000012' }) });
    assert.equal(response.status, 202);
    const { session: id } = await response.json();
    await waitState(manager, id, 'waiting');
    const status = await (await fetch(base + '/api/session/' + id)).json();
    assert.equal(status.code, 'ABCD-EFGH');
    assert.ok(Array.isArray(status.diagnostics));
    const duplicate = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '254700000012' }) });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).session, id);
    const dashboard = await (await fetch(base + '/api/dashboard')).json();
    assert.equal(dashboard.counts.pairing, 1);
    assert.equal(dashboard.botProcesses, 1);
    assert.ok(!JSON.stringify(dashboard.sessions).includes('ABCD-EFGH'));
    assert.equal((await fetch(base + '/api/session/' + 'a'.repeat(20))).status, 404);
    const limited = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '254700000013' }) });
    assert.equal(limited.status, 503);
  } finally { await closeServer(server); }
});

test('HTTP rate-limit response includes Retry-After and does not leak credentials', async () => {
  const manager = setup({ output: 'Pairing code request failed: rate-overlimit\nsecret: should-not-appear\nSESSION_ID=not-for-browser' });
  const server = createApp(manager);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await (await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '254700000014' }) })).json();
    await waitState(manager, initial.session, 'rate_limited');
    const response = await fetch(base + '/api/pair', { method: 'POST', body: JSON.stringify({ number: '254700000014' }) });
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('retry-after')) >= 60);
    const body = await response.json();
    assert.match(body.error, /rate-limited/);
    assert.ok(!JSON.stringify(body).includes('not-for-browser'));
    const status = await (await fetch(base + '/api/session/' + initial.session)).json();
    assert.ok(!status.diagnostics.join('\n').includes('not-for-browser'));
    assert.ok(!status.diagnostics.join('\n').includes('should-not-appear'));
  } finally { await closeServer(server); }
});
