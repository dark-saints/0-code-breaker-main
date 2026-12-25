'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { PersistentStore, snapshotInstance, restoreInstance, extractRemoteSessionId, StorageConflict } = require('./durable-store');

require('./patch-browser-label');

const BRAND = '𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ';
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 5000);
const DATA_DIR = path.resolve(process.env.CODE_BREAKER_DATA_DIR || path.join(__dirname, 'data'));
const ID_PATTERN = /^[a-f0-9]{20}$/;
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CODE_PATTERNS = [
  /pairing(?:\s|-)?code(?:\s+generated)?\s*[:：=]?\s*["']?([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})\b/i,
  /code\s+for\s+phone(?:\s+number)?\s*[:：=]?\s*([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})\b/i,
  /["']?(?:pairingCode|pairing_code)["']?\s*[:=]\s*["']([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})["']/i,
];
const CONNECTED = /(?:connection\s+is\s+open|connection\s+opened|whatsapp\s+connected|connected\s+to\s+whatsapp|bot\s+is\s+online|logged\s+in\s+successfully|successfully\s+logged\s+in|session\s+authenticated|credentials\s+saved\s+successfully)/i;
const RATE_LIMITED = /(?:rate[\s_-]*over[\s_-]*limit|rate[\s_-]*limit(?:ed|ing)?|too\s+many\s+(?:requests|attempts)|\bHTTP\s*429\b|\bstatus(?:Code)?\s*[:=]\s*429\b)/i;
const FAILURE = /(?:all\s+three\s+pairing\s+requests\s+failed|pairing\s+(?:code\s+)?request\s+failed|pairing\s+failed|could\s+not\s+(?:link|pair)|credentials\s+save\s+failed|logged\s+out|device\s+removed)/i;
const PAGE = fs.readFileSync(path.join(__dirname, 'pairing.html'), 'utf8');
const TERMINAL = new Set(['failed', 'expired', 'rate_limited', 'stopped', 'deleted']);
const ACTIVE = new Set(['starting', 'waiting', 'connected', 'offline', 'reconnecting']);
// Copy only source paths that exist in vendor/bot. App-State lives under commands/App-State;
// there is no vendor/bot/app-state directory in this distribution.
const BOT_FILES = ['index.js', 'handler.js', 'database.js', 'package.json', 'commands', 'utils'];

function maskNumber(number) { return !number ? 'Saved session' : number.length < 7 ? '••••' : number.slice(0, 3) + '••••' + number.slice(-3); }
function publicSession(session, includeDiagnostics = false, exposeCode = true) {
  const value = {
    id: session.id, number: maskNumber(session.number), state: session.state,
    code: exposeCode ? session.code || null : null, error: session.error || null,
    createdAt: session.createdAt, codeIssuedAt: session.codeIssuedAt || null, expiresAt: session.expiresAt || null,
    connectedAt: session.connectedAt || null, retryAt: session.retryAt || null,
    retryAfterSeconds: session.retryAt ? Math.max(0, Math.ceil((session.retryAt - Date.now()) / 1000)) : 0,
    credentialsDirectoryReady: session.credentialsDirectoryReady,
    credentialsSavedAt: session.credentialsSavedAt || null, credentialsRestored: session.credentialsRestored || false,
    credentialsError: session.credentialsError || null, processRunning: Boolean(session.child), independentDevice: true,
    deviceDirectory: `instance-${session.id}`, botPort: session.botPort,
  };
  if (includeDiagnostics) value.diagnostics = session.logLines.slice(-25).map(item => item.message);
  return value;
}
function atomicJson(filename, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode }); fs.renameSync(temporary, filename);
}
function savedRemoteSessionId(cwd) {
  try { return extractRemoteSessionId(fs.readFileSync(path.join(cwd, '.env'), 'utf8')); }
  catch { return ''; }
}
function stopChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.codeBreakerProcessGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* It may already have exited. */ }
}
function boundedDiagnostic(value) {
  return String(value).slice(0, 700).replace(/\b\d{8,15}\b/g, '[phone redacted]')
    .replace(/(?<![A-Za-z0-9])[A-Z0-9]{4}-[A-Z0-9]{4}(?![A-Za-z0-9])/gi, '[pairing code redacted]')
    .replace(/((?:token|password|secret|apikey|api_key|session_id|pairing_token)\s*[:=]\s*)\S+/gi, '$1[redacted]');
}
function capacityError() { return Object.assign(new Error('The configured independent bot-instance limit has been reached. Delete a stopped bot or increase MAX_INSTANCES only if the dyno has enough memory.'), { status: 503, code: 'INSTANCE_LIMIT' }); }

class PairingManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.now = options.now || Date.now;
    this.cwd = path.resolve(options.cwd || __dirname);
    this.dataDir = path.resolve(options.dataDir || DATA_DIR);
    this.store = options.store || new PersistentStore({ dataDir: this.dataDir, backend: options.storageBackend || (options.dataDir ? 'local' : 'auto'), required: options.requiredStorage, databaseUrl: options.databaseUrl });
    this.entry = options.entry ? path.resolve(options.entry) : (options.botSource ? path.resolve(options.botSource) : path.join(this.cwd, 'vendor', 'bot', 'index.js'));
    this.explicitEntry = Boolean(options.entry);
    this.botSourceDir = options.botSourceDir || path.join(this.cwd, 'vendor', 'bot');
    this.maxInstances = Math.max(1, Number(options.maxInstances || options.maxSessions || process.env.MAX_INSTANCES || 3));
    this.startTimeoutMs = Number(options.startTimeoutMs || process.env.PAIRING_START_TIMEOUT_MS || 120000);
    this.codeTtlMs = Number(options.codeTtlMs || process.env.PAIRING_CODE_TTL_MS || 300000);
    this.retentionMs = Number(options.retentionMs || process.env.PAIRING_RETENTION_MS || 3600000);
    this.cooldownMs = Number(options.cooldownMs || process.env.PAIRING_RATE_COOLDOWN_MS || 600000);
    this.autoResume = options.autoResume ?? process.env.AUTO_RESUME !== 'false';
    this.firstBotPort = Number(options.firstBotPort || process.env.BOT_PORT || PORT + 1);
    this.sessions = new Map(); this.idempotency = new Map();
    this.stateRevision = 0; this.storeReady = false; this.initialized = false;
    this.persistenceError = null; this.metadataSaveQueue = Promise.resolve(); this.metadataDirty = false;
    this.startedAt = this.now(); this.credentialToken = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.loadLocal();
  }

  async init() {
    if (this.initialized) return this;
    await this.store.init();
    this.storeReady = this.store.ready;
    if (this.storeReady) {
      try {
        const row = await this.store.get('state');
        if (row.value) this.applyMetadata(row.value, row.revision);
        else if (this.sessions.size) this.save();
        else this.stateRevision = 0;
      } catch (error) { this.persistenceError = `Saved instance metadata could not be restored: ${error.code || 'storage error'}. Pairing is disabled to prevent credential loss.`; this.log(this.persistenceError); }
    }
    this.initialized = true;
    if (!this.storeReady) this.log(this.store.error || 'Persistent storage unavailable; pairing disabled.');
    return this;
  }

  loadLocal() {
    let state = null;
    try { state = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'pairing', 'sessions.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') this.persistenceError = 'Saved local instance metadata is unreadable.'; }
    if (state) this.applyMetadata(state, Number(state.revision) || 0);
  }

  applyMetadata(state, revision) {
    this.sessions.clear(); this.idempotency.clear(); this.stateRevision = revision || 0;
    for (const row of Array.isArray(state.sessions) ? state.sessions.slice(-50) : []) {
      if (!row || !ID_PATTERN.test(row.id || '')) continue;
      const dir = this.instancePaths(row.id, row);
      fs.mkdirSync(dir.authDir, { recursive: true, mode: 0o700 });
      const saved = ['connected', 'offline', 'reconnecting'].includes(row.state);
      const session = { ...row, ...dir, child: null, buffer: '', logLines: [], launchQueue: Promise.resolve(),
        state: saved ? 'offline' : ['waiting', 'starting', 'expired', 'failed', 'rate_limited', 'stopped'].includes(row.state) ? row.state : 'expired',
        code: saved ? null : row.code || null,
        error: saved ? 'The previous bot process stopped. Reconnect this device to restore its own saved credentials.' : row.error || 'The instance stopped while the service was offline.',
        credentialsDirectoryReady: fs.existsSync(dir.authDir), codeTimer: null, startTimer: null, killTimer: null };
      if (session.state === 'expired' || session.state === 'failed' || session.state === 'stopped') session.code = null;
      this.sessions.set(session.id, session);
    }
    for (const item of Array.isArray(state.idempotency) ? state.idempotency.slice(-100) : []) if (item.key && this.sessions.has(item.instanceId)) this.idempotency.set(item.key, item.instanceId);
    this.legacyRemoteImported = Boolean(state.legacyRemoteImported);
  }

  metadata() {
    return { version: 2, revision: this.stateRevision, legacyRemoteImported: this.legacyRemoteImported,
      idempotency: [...this.idempotency].map(([key, instanceId]) => ({ key, instanceId })),
      sessions: [...this.sessions.values()].filter(s => s.state !== 'deleted').map(s => ({ id: s.id, entry: s.entry || null, runtimeRelative: path.relative(this.dataDir, s.runtimeDir), authRelative: path.relative(this.dataDir, s.authDir), number: s.number, state: s.state, createdAt: s.createdAt,
        credentialsSavedAt: s.credentialsSavedAt || null, remoteSessionId: s.remoteSessionId || null, code: s.code, codeIssuedAt: s.codeIssuedAt, expiresAt: s.expiresAt, connectedAt: s.connectedAt, retryAt: s.retryAt,
        rateAttempts: s.rateAttempts || 0, authDirName: `auth`, error: s.state === 'offline' ? s.error : s.error || null })) };
  }

  log(message) { this.emit('log', boundedDiagnostic(message)); }
  save() {
    this.metadataDirty = true;
    try { atomicJson(path.join(this.dataDir, 'pairing', 'sessions.json'), this.metadata()); }
    catch (error) { this.persistenceError = `Local metadata checkpoint failed (${error.code || 'error'}).`; this.log(this.persistenceError); }
    if (!this.storeReady) return;
    this.metadataSaveQueue = this.metadataSaveQueue.then(async () => {
      let attempts = 0;
      while (this.metadataDirty && attempts++ < 3) {
        this.metadataDirty = false;
        const value = this.metadata();
        try { this.stateRevision = await this.store.put('state', value, this.stateRevision); this.persistenceError = null; }
        catch (error) {
          this.metadataDirty = true;
          if (error instanceof StorageConflict) { const current = await this.store.get('state'); this.stateRevision = current.revision; continue; }
          this.persistenceError = `Instance metadata save failed (${error.code || 'storage error'}). Recent instance changes may not survive a dyno restart.`;
          this.log(this.persistenceError); break;
        }
      }
    }).catch(error => { this.persistenceError = `Instance metadata queue failed (${error.code || 'storage error'}).`; });
    return this.metadataSaveQueue;
  }

  instancePaths(id, previous = {}) {
    const instanceRoot = path.join(this.dataDir, 'instances', id);
    // Never reuse a phone-derived path. Every independent device owns a UUID tree.
    const authDir = path.resolve(this.dataDir, previous.authRelative || path.relative(this.dataDir, path.join(instanceRoot, 'auth')));
    const runtimeDir = path.resolve(this.dataDir, previous.runtimeRelative || path.relative(this.dataDir, path.join(instanceRoot, 'runtime')));
    for (const directory of [instanceRoot, authDir, runtimeDir]) {
      if (directory !== this.dataDir && !directory.startsWith(this.dataDir + path.sep)) throw new Error('Instance path escapes the data root.');
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    fs.accessSync(authDir, fs.constants.R_OK | fs.constants.W_OK);
    return { instanceRoot, authDir, runtimeDir, homeDir: path.join(instanceRoot, 'home'), tmpDir: path.join(instanceRoot, 'tmp'),
      cacheDir: path.join(instanceRoot, 'cache'), cwd: runtimeDir };
  }

  nextPort() {
    const used = new Set([...this.sessions.values()].map(s => s.botPort));
    let port = this.firstBotPort;
    for (let i = 0; i < 1000 && used.has(port); i++) port++;
    return port;
  }

  create(number, options = {}) {
    if (!this.storeReady) throw Object.assign(new Error(this.store.error || 'Persistent storage is not ready.'), { status: 503 });
    const active = [...this.sessions.values()].filter(s => s.state !== 'deleted').length;
    if (active >= this.maxInstances) {
      const terminal = [...this.sessions.values()].find(s => !s.child && TERMINAL.has(s.state));
      if (terminal) this.sessions.delete(terminal.id); else throw capacityError();
    }
    const id = crypto.randomBytes(10).toString('hex');
    const paths = this.instancePaths(id, {});
    const session = { id, number, state: 'restoring', code: null, error: null, child: null, botPort: this.nextPort(),
      entry: this.explicitEntry ? this.entry : null, createdAt: this.now(), codeIssuedAt: null, expiresAt: null, retryAt: null, connectedAt: null, rateAttempts: 0,
      ...paths, credentialsDirectoryReady: true, buffer: '', logPending: '', logLines: [],
      startTimer: null, codeTimer: null, killTimer: null, credentialsSavedAt: null, credentialsRestored: false,
      remoteSessionId: options.remoteSessionId || null, launchGeneration: 0, launchQueue: Promise.resolve(), deleted: false,
      idempotencyKey: options.idempotencyKey || null };
    this.sessions.set(id, session);
    if (session.idempotencyKey) this.idempotency.set(session.idempotencyKey, id);
    this.provision(session);
    this.save(); this.emit('update', session);
    return session;
  }

  provision(session) {
    for (const directory of [session.homeDir, session.tmpDir, session.cacheDir, session.cwd]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(session.cwd, '.env'), '', { mode: 0o600, flag: 'a' });
    if (this.entry === path.join(this.cwd, 'vendor', 'bot', 'index.js')) {
      // Runtime cwd, __dirname, DB files and command caches live in this copy.
      for (const name of BOT_FILES) {
        const target = path.join(session.cwd, 'bot', name);
        if (name === 'package.json') {
          const metadata = JSON.parse(fs.readFileSync(path.join(this.botSourceDir, name), 'utf8'));
          metadata.name = `zero-code-breaker-instance-${session.id}`; fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
        } else fs.cpSync(path.join(this.botSourceDir, name), target, { recursive: true, force: false });
      }
    }
    for (const directory of ['data', 'media']) fs.mkdirSync(path.join(session.runtimeDir, directory), { recursive: true, mode: 0o700 });
  }

  cooldownError(session) {
    if (!session?.retryAt || session.retryAt <= this.now()) return null;
    return `This device is cooling down after WhatsApp rate-overlimit. Retry this device after ${Math.ceil((session.retryAt - this.now()) / 1000)} seconds. Other devices are not stopped.`;
  }

  pair(number, options = {}) {
    if (!this.storeReady && !this.initialized) throw Object.assign(new Error('The pairing service is restoring its persistent store. Try again in a moment.'), { status: 503 });
    if (options.instanceId) {
      const existing = this.sessions.get(options.instanceId);
      if (!existing || existing.state === 'deleted') return { status: 404, error: 'Instance not found. Create a new independent device instead.' };
      return this.requestCode(existing, options);
    }
    if (options.idempotencyKey && this.idempotency.has(options.idempotencyKey)) {
      const existing = this.sessions.get(this.idempotency.get(options.idempotencyKey));
      if (existing && existing.state !== 'deleted') return { status: 200, session: existing, idempotent: true };
    }
    try {
      const session = this.create(number, options);
      this.launch(session, { newDevice: true });
      return { status: 202, session };
    } catch (error) { return { status: error.status || 500, error: error.message, retryAt: error.retryAt }; }
  }

  requestCode(session, options = {}) {
    const cooldown = this.cooldownError(session);
    if (cooldown) return { status: 429, error: cooldown, retryAt: session.retryAt, session };
    if (session.state === 'connected') return { status: 409, error: 'This device is already connected. Each new linked device needs a separate instance.', session };
    if (session.child && options.reconnect) { session.reconnectAfterStop = true; session.state = 'reconnecting'; session.code = null; session.error = null; this.stop(session); this.save(); return { status: 202, session }; }
    if (session.child || ['starting', 'waiting', 'reconnecting', 'restoring'].includes(session.state)) return { status: 200, session, idempotent: true };
    session.code = null; session.codeIssuedAt = null; session.expiresAt = null; session.error = null; session.state = 'starting'; session.retryAt = 0;
    this.launch(session, { reconnect: true }); return { status: 202, session };
  }

  launch(session, options = {}) {
    if (session.child || session.deleted || !this.storeReady) return session;
    const generation = ++session.launchGeneration;
    session.state = options.reconnect && session.credentialsSavedAt ? 'reconnecting' : 'starting';
    session.launchQueue = session.launchQueue.then(async () => {
      if (session.deleted || generation !== session.launchGeneration) return;
      let remoteId = options.newDevice ? '' : session.remoteSessionId || '';
      // Only an old single-bot deployment can import its own handle once. Never
      // copy the operator handle to a newly created device or another instance.
      if (options.newDevice && !this.legacyRemoteImported && this.sessions.size === 1) {
        remoteId = savedRemoteSessionId(this.cwd) || extractRemoteSessionId(process.env.SESSION_ID);
        if (remoteId) this.legacyRemoteImported = true;
      }
      try {
        if (!options.newDevice) {
          const stored = await this.store.get(`instance:${session.id}`);
          if (stored.value) {
            session.credentialsRestored = restoreInstance(stored.value, session) > 0;
            session.remoteSessionId = stored.value.remoteSessionId || session.remoteSessionId;
            remoteId = session.remoteSessionId || remoteId;
            session.credentialsSavedAt = stored.value.capturedAt || null;
          }
        }
      } catch (error) { return this.failed(session, `Saved credentials could not be restored (${error.code || 'storage error'}). The bot was not started to avoid overwriting its authentication.`); }
      if (session.deleted || generation !== session.launchGeneration) return;
      try { this.spawnInstance(session, remoteId, generation); }
      catch (error) { this.failed(session, `Credentials directory or bot startup failed: ${error.message}`); }
    }).catch(error => this.failed(session, error.message));
    return session;
  }

  spawnInstance(session, remoteId, generation) {
    if (session.child || session.deleted || generation !== session.launchGeneration) return;
    const rssWarnMb = process.env.CODE_BREAKER_RSS_WARN_MB || process.env.JUNE_RSS_WARN_MB || '350';
    const maxStoredChats = process.env.CODE_BREAKER_MAX_STORED_CHATS || process.env.JUNE_MAX_STORED_CHATS || '150';
    const maxMediaMb = process.env.CODE_BREAKER_MAX_MEDIA_MB || process.env.JUNE_MAX_MEDIA_MB || '48';
    const hotReload = process.env.CODE_BREAKER_HOT_RELOAD || process.env.JUNE_HOT_RELOAD || 'false';
    const env = { ...process.env, PAIRING_NUMBER: session.number, PORT: String(session.botPort),
      JUNE_SESSION_DIR: session.authDir, CODE_BREAKER_SESSION_DIR: session.authDir,
      JUNE_DB_DIR: path.join(session.runtimeDir, 'data'), CODE_BREAKER_DB_DIR: path.join(session.runtimeDir, 'data'),
      JUNE_DB_FILE: path.join(session.runtimeDir, 'data', 'code-breaker.db'),
      JUNE_DB_BACKUP_FILE: path.join(session.runtimeDir, 'data', 'code-breaker.db.backup'),
      CODE_BREAKER_DB_FILE: path.join(session.runtimeDir, 'data', 'code-breaker.db'),
      CODE_BREAKER_DB_BACKUP_FILE: path.join(session.runtimeDir, 'data', 'code-breaker.db.backup'),
      CODE_BREAKER_RSS_WARN_MB: rssWarnMb, JUNE_RSS_WARN_MB: rssWarnMb,
      CODE_BREAKER_MAX_STORED_CHATS: maxStoredChats, JUNE_MAX_STORED_CHATS: maxStoredChats,
      CODE_BREAKER_MAX_MEDIA_MB: maxMediaMb, JUNE_MAX_MEDIA_MB: maxMediaMb,
      CODE_BREAKER_HOT_RELOAD: hotReload, JUNE_HOT_RELOAD: hotReload,
      CODE_BREAKER_DATA_DIR: this.dataDir, CODE_BREAKER_INSTANCE_ID: session.id, INSTANCE_ID: session.id,
      BOT_PROCESS_ID: session.id, HOME: session.homeDir, TMPDIR: session.tmpDir, TMP: session.tmpDir, TEMP: session.tmpDir,
      XDG_DATA_HOME: path.join(session.homeDir, '.local', 'share'), XDG_CACHE_HOME: session.cacheDir, XDG_CONFIG_HOME: path.join(session.homeDir, '.config'),
      CODE_BREAKER_CREDENTIAL_ROOT: session.instanceRoot, CODE_BREAKER_SUPERVISOR_PORT: String(this.webPort || PORT),
      CODE_BREAKER_CREDENTIAL_TOKEN: this.credentialToken, FORCE_COLOR: '0', NO_COLOR: '1',
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${path.join(__dirname, 'auth-preflight.js')}`.trim() };
    if (remoteId) env.SESSION_ID = remoteId; else delete env.SESSION_ID;
    if (this.scenarioFile) env.FAKE_SCENARIO_FILE = this.scenarioFile;
    for (const directory of [session.homeDir, session.tmpDir, session.cacheDir]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, [session.entry || this.entry], { cwd: session.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    child.codeBreakerProcessGroup = process.platform !== 'win32';
    session.child = child; session.state = 'starting'; session.error = null; session.credentialsDirectoryReady = true;
    this.log(`${BRAND}: independent device ${session.id.slice(0, 8)} started for ${maskNumber(session.number)}.`);
    const consume = chunk => {
      if (this.sessions.get(session.id) !== session || session.deleted) return;
      const output = chunk.toString('utf8').replace(ANSI, '');
      session.buffer = (session.buffer + output).slice(-32000);
      for (const rawLine of output.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        const safe = boundedDiagnostic(rawLine);
        session.logLines.push({ at: this.now(), message: safe.slice(0, 400) }); this.log(safe);
      }
      if (session.logLines.length > 60) session.logLines.splice(0, session.logLines.length - 60);
      if (session.state === 'connected' || TERMINAL.has(session.state)) return;
      if (CONNECTED.test(output)) { this.connected(session); return; }
      if (RATE_LIMITED.test(output)) { this.rateLimited(session, output); return; }
      if (session.state === 'starting' || session.state === 'waiting') {
        for (const pattern of CODE_PATTERNS) {
          const match = session.buffer.match(pattern); if (!match) continue;
          session.code = `${match[1]}-${match[2]}`.toUpperCase(); session.codeIssuedAt = this.now(); session.expiresAt = this.now() + this.codeTtlMs;
          session.state = 'waiting'; session.error = null; session.retryAt = 0;
          clearTimeout(session.startTimer); clearTimeout(session.codeTimer); session.startTimer = null;
          session.codeTimer = setTimeout(() => this.expired(session), this.codeTtlMs); session.codeTimer.unref?.();
          session.buffer = ''; this.log('Actual WhatsApp pairing code received. It expires in 5 minutes; enter it in Linked devices for this device.');
          this.save(); this.flushCredentials(session, 'code'); this.emit('update', session); break;
        }
      }
      if (FAILURE.test(output) && ['starting', 'waiting', 'reconnecting'].includes(session.state)) this.failed(session, boundedDiagnostic(output));
    };
    child.stdout.on('data', consume); child.stderr.on('data', consume);
    child.on('error', error => { if (this.sessions.get(session.id) === session) this.failed(session, `Bot process could not start: ${error.message}`); });
    child.on('close', (code, signal) => {
      clearTimeout(session.startTimer); clearTimeout(session.codeTimer); clearTimeout(session.killTimer);
      session.startTimer = session.codeTimer = session.killTimer = null; session.child = null;
      if (this.sessions.get(session.id) !== session || session.deleted) return;
      if (session.reconnectAfterStop) { session.reconnectAfterStop = false; this.save(); this.launch(session, { reconnect: true }); this.emit('update', session); return; }
      if (session.state === 'connected') { session.state = 'offline'; session.error = 'This device stopped. Its saved credentials are retained; other devices continue independently.'; }
      else if (['starting', 'waiting', 'reconnecting'].includes(session.state)) this.failed(session, `This device stopped before linking (exit ${code ?? signal ?? 'unknown'}). No successful connection is reported.`);
      this.save(); this.flushCredentials(session, 'exit').catch(error => this.log(`Exit backup failed: ${error.message}`)); this.emit('update', session);
    });
    session.startTimer = setTimeout(() => {
      if (session.state === 'starting' || session.state === 'reconnecting') this.failed(session, 'No real WhatsApp pairing code was received within the startup timeout. Check this device\'s diagnostics. No connection is claimed.');
    }, this.startTimeoutMs); session.startTimer.unref?.();
    this.save(); return session;
  }

  flushCredentials(session, reason) {
    if (!this.storeReady || session.deleted) return Promise.resolve();
    session.credentialQueue = (session.credentialQueue || Promise.resolve()).then(async () => {
      if (session.deleted) return;
      try {
        const snapshot = snapshotInstance(session);
        await this.store.put(`instance:${session.id}`, snapshot);
        session.credentialsSavedAt = snapshot.capturedAt; session.credentialsError = snapshot.warnings[0] || null;
        this.save();
        if (snapshot.warnings.length) this.log(`Device ${session.id.slice(0, 8)} backup warning: ${snapshot.warnings[0]}`);
      } catch (error) { session.credentialsError = `Durable credential backup failed (${error.code || 'storage error'}). The bot continues but its latest credentials are not yet saved.`; this.log(session.credentialsError); }
      this.emit('update', session);
    }); return session.credentialQueue;
  }

  connected(session) {
    if (session.state === 'connected' || session.deleted) return;
    session.state = 'connected'; session.code = null; session.error = null; session.retryAt = 0; session.connectedAt = this.now();
    clearTimeout(session.startTimer); clearTimeout(session.codeTimer); clearTimeout(session.killTimer); session.startTimer = session.codeTimer = session.killTimer = null;
    session.remoteSessionId = savedRemoteSessionId(session.cwd) || session.remoteSessionId || '';
    this.log(`${BRAND}: WhatsApp confirmed device ${session.id.slice(0, 8)}. Its independent credentials are being saved to durable storage.`);
    this.save(); this.flushCredentials(session, 'connected'); this.emit('update', session);
  }

  rateLimited(session, output) {
    clearTimeout(session.startTimer); clearTimeout(session.codeTimer); session.startTimer = session.codeTimer = null; session.code = null;
    session.rateAttempts = (session.rateAttempts || 0) + 1;
    const explicit = /(?:retry[\s_-]*after|try\s+again\s+in)\s*[:=]?\s*(\d+)\s*(seconds?|minutes?|s\b|m\b)?/i.exec(output);
    let delay = Math.min(this.cooldownMs * 2 ** Math.min(session.rateAttempts - 1, 5), 21600000);
    if (explicit) { delay = Math.max(60000, Number(explicit[1]) * (/min|m\b/i.test(explicit[2] || '') ? 60000 : 1000)); delay = Math.min(delay, 21600000); }
    session.retryAt = this.now() + delay; session.state = 'rate_limited';
    session.error = `This device's pairing request failed: rate-overlimit. WhatsApp requires a cooldown; retry this device after ${Math.ceil(delay / 1000)} seconds. Other devices are not stopped.`;
    this.log(session.error); this.stop(session); this.save(); this.emit('update', session);
  }

  failed(session, message) {
    if (session.deleted || session.state === 'connected' || TERMINAL.has(session.state)) return;
    session.state = 'failed'; session.code = null; session.error = boundedDiagnostic(message) || 'Pairing failed. No successful connection is reported.';
    clearTimeout(session.startTimer); clearTimeout(session.codeTimer); session.startTimer = session.codeTimer = null;
    this.stop(session); this.save(); this.flushCredentials(session, 'failed').catch(() => {}); this.emit('update', session);
  }

  expired(session) {
    if (session.state !== 'waiting' || session.deleted) return;
    session.state = 'expired'; session.code = null; session.error = 'This device\'s code expired. Request a new code for this device. No connection is claimed.';
    this.stop(session); this.save(); this.emit('update', session);
  }

  stop(session, state = null) {
    if (!session) return;
    stopChild(session.child);
    if (state) { session.state = state; session.code = null; }
    if (session.child && !session.killTimer) { session.killTimer = setTimeout(() => stopChild(session.child, 'SIGKILL'), 5000); session.killTimer.unref?.(); }
  }

  stopInstance(session) {
    session.reconnectAfterStop = false;
    if (session.child) this.stop(session, 'offline');
    else if (session.state !== 'connected') { session.state = 'stopped'; session.code = null; }
    session.error = 'This device was stopped by the user. Other devices continue independently. Its saved credentials are retained.';
    this.save(); this.emit('update', session);
  }

  async reconnect(session) {
    const result = this.requestCode(session, { reconnect: true });
    if (result.status === 202) this.save();
    return result;
  }

  async deleteInstance(session) {
    this.stop(session); session.deleted = true; session.state = 'deleted'; session.code = null;
    session.launchGeneration++; this.sessions.delete(session.id);
    for (const [key, id] of this.idempotency) if (id === session.id) this.idempotency.delete(key);
    this.save();
    if (this.storeReady) await this.store.delete(`instance:${session.id}`);
    const deadline = Date.now() + 5500;
    while (session.child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    fs.rmSync(session.instanceRoot, { recursive: true, force: true });
  }

  status(id) { return this.sessions.get(id); }

  dashboard() {
    const counts = { connected: 0, pairing: 0, rateLimited: 0, expired: 0, failed: 0, disconnected: 0, stopped: 0 };
    const rows = [...this.sessions.values()].filter(s => !s.deleted).map(session => {
      if (session.state === 'connected') counts.connected++;
      else if (['starting', 'waiting', 'reconnecting', 'restoring'].includes(session.state)) counts.pairing++;
      else if (session.state === 'rate_limited') counts.rateLimited++;
      else if (session.state === 'expired') counts.expired++;
      else if (session.state === 'offline') counts.disconnected++;
      else if (session.state === 'stopped') counts.stopped++;
      else counts.failed++;
      return publicSession(session, false, false);
    }).sort((a, b) => b.createdAt - a.createdAt);
    const persistenceError = this.persistenceError || this.store.error;
    return { brand: BRAND, counts, sessions: rows, memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      uptimeSeconds: Math.floor((this.now() - this.startedAt) / 1000),
      persistence: this.storeReady && !persistenceError ? 'enabled' : 'error', persistenceError: persistenceError || null,
      storage: this.store.info(), botProcesses: [...this.sessions.values()].filter(s => s.child).length,
      maxInstances: this.maxInstances, instances: this.sessions.size, samePhoneIndependentDevices: true,
      warning: 'WhatsApp still enforces its own linked-device and pairing rate limits. A cooldown on one device does not stop the others, but WhatsApp can rate-limit the phone across devices.' };
  }

  async resume() {
    if (!this.autoResume || !this.storeReady) return [];
    const restored = [];
    const previous = Array.from(this.sessions.values()).filter(s => !s.deleted && !s.child).sort((a, b) => a.createdAt - b.createdAt).slice(0, this.maxInstances);
    for (const session of previous) {
      if (session.child || session.deleted) continue;
      try { this.launch(session, { reconnect: true }); restored.push(session); }
      catch (error) { this.failed(session, `Saved-session reconnect could not start: ${error.message}`); }
    }
    if (!restored.length && !this.sessions.size) {
      const remoteId = savedRemoteSessionId(this.cwd);
      if (remoteId) { const session = this.create(''); session.remoteSessionId = remoteId; this.legacyRemoteImported = true; this.launch(session, { reconnect: true }); restored.push(session); }
    }
    return restored;
  }

  prune() {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, session] of this.sessions) {
      if (TERMINAL.has(session.state) && !session.child && session.createdAt < cutoff && session.state !== 'rate_limited') this.sessions.delete(id);
    }
    this.save();
  }

  async shutdown() {
    const children = [];
    for (const session of this.sessions.values()) {
      clearTimeout(session.startTimer); clearTimeout(session.codeTimer); clearTimeout(session.killTimer);
      stopChild(session.child);
      if (session.child) children.push(session);
      if (['starting', 'waiting', 'reconnecting'].includes(session.state)) { session.state = 'offline'; session.code = null; session.error = 'The pairing service stopped. Reconnect this device when it is online.'; }
    }
    this.save();
    const deadline = Date.now() + 5000;
    while (children.some(s => s.child) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    await Promise.all([...this.sessions.values()].map(s => this.flushCredentials(s, 'shutdown')));
    await this.metadataSaveQueue.catch(() => {});
    await this.store.close();
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store, max-age=0', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); res.end(body);
}
function json(res, status, body) { return send(res, status, JSON.stringify(body)); }
function resultJson(res, result) {
  if (result.retryAt) res.setHeader('Retry-After', String(Math.max(1, Math.ceil((result.retryAt - Date.now()) / 1000))));
  const { status, error, session, retryAt, idempotent } = result;
  return json(res, status, { error, session: session?.id, state: session?.state, code: session?.code || null, retryAt, idempotent: Boolean(idempotent), ...(session ? publicSession(session) : {}) });
}

function createApp(manager) {
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname; } catch { return json(res, 400, { error: 'Invalid request URL.' }); }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/pair')) return send(res, 200, PAGE, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/health') return json(res, manager.storeReady ? 200 : 503, { status: manager.storeReady ? 'ok' : 'storage_unavailable', brand: BRAND, ...manager.dashboard().counts });
    if (req.method === 'GET' && pathname === '/api/dashboard') return json(res, 200, manager.dashboard());
    if (req.method === 'GET' && pathname === '/api/instances') return json(res, 200, manager.dashboard());
    const match = pathname.match(/^\/api\/session\/([a-f0-9]{20})$/i);
    if (req.method === 'GET' && match) {
      const session = manager.status(match[1].toLowerCase()); return session ? json(res, 200, publicSession(session, true)) : json(res, 404, { state: 'unknown', error: 'Instance not found. Generate a code for a new independent device.' });
    }
    const instanceMatch = pathname.match(/^\/api\/instances\/([a-f0-9]{20})(?:\/(code|reconnect|stop))?$/i);
    if (instanceMatch) {
      const session = manager.status(instanceMatch[1].toLowerCase());
      if (!session) return json(res, 404, { error: 'Instance not found.' });
      if (req.method === 'GET') return json(res, 200, publicSession(session, true));
      if (req.method === 'DELETE') return manager.deleteInstance(session).then(() => json(res, 200, { deleted: true, instance: session.id })).catch(error => json(res, 500, { error: error.message }));
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' });
      if (instanceMatch[2] === 'stop') { manager.stopInstance(session); return resultJson(res, { status: 200, session }); }
      return resultJson(res, instanceMatch[2] === 'reconnect' ? manager.requestCode(session, { reconnect: true }) : manager.pair(session.number, { instanceId: session.id }));
    }
    if (req.method === 'POST' && pathname.startsWith('/api/internal/credentials/')) {
      const remote = req.socket.remoteAddress;
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return json(res, 403, { error: 'Forbidden.' });
      if (req.headers.authorization !== `Bearer ${manager.credentialToken}`) return json(res, 403, { error: 'Forbidden.' });
      const session = manager.status(pathname.split('/').pop());
      if (!session || session.deleted) return json(res, 404, { error: 'Instance not found.' });
      req.resume(); manager.flushCredentials(session, 'write').then(() => json(res, session.credentialsError ? 503 : 200, { saved: !session.credentialsError, error: session.credentialsError })).catch(error => json(res, 503, { error: error.message }));
      return;
    }
    if (req.method !== 'POST' || !['/api/pair', '/api/instances'].includes(pathname)) return json(res, 404, { error: 'Not found.' });
    let raw = ''; let tooLarge = false;
    req.on('data', chunk => { raw += chunk; if (raw.length > 2048 && !tooLarge) { tooLarge = true; json(res, 413, { error: 'Request is too large.' }); req.destroy(); } });
    req.on('end', () => {
      if (tooLarge) return;
      let body; try { body = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'Invalid request data.' }); }
      const instanceId = body.instanceId ? String(body.instanceId).toLowerCase() : null;
      if (instanceId && !ID_PATTERN.test(instanceId)) return json(res, 400, { error: 'Invalid instance ID.' });
      const existing = instanceId ? manager.status(instanceId) : null;
      const number = String(existing?.number || body.number || '').replace(/\D/g, '');
      if (!ID_PATTERN.test(instanceId || '') && (number.length < 8 || number.length > 15 || number.startsWith('0'))) return json(res, 400, { error: 'Enter the full WhatsApp number with country code, digits only.' });
      const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 128) : null;
      if (idempotencyKey && !/^[a-zA-Z0-9_-]+$/.test(idempotencyKey)) return json(res, 400, { error: 'Invalid request ID.' });
      return resultJson(res, manager.pair(number, { instanceId, idempotencyKey }));
    });
  });
  return server;
}

async function main() {
  const manager = new PairingManager();
  await manager.init();
  manager.on('log', message => console.log(`[${BRAND}] ${message}`));
  const server = createApp(manager);
  const pruneTimer = setInterval(() => manager.prune(), 60000); pruneTimer.unref?.();
  server.listen(PORT, '0.0.0.0', () => {
    manager.webPort = PORT;
    console.log(`${BRAND} pairing service on port ${PORT}; storage=${manager.store.info().backend}/${manager.store.status}; max independent devices=${manager.maxInstances}`);
    if (manager.storeReady) manager.resume().catch(error => console.error(`${BRAND}: saved-device reconnect failed: ${error.message}`));
  });
  server.on('error', error => { console.error(`${BRAND}: web server error: ${error.message}`); process.exitCode = 1; });
  let shuttingDown = false;
  const shutdown = () => { if (shuttingDown) return; shuttingDown = true; clearInterval(pruneTimer); server.close(); manager.shutdown().catch(error => console.error(`${BRAND}: shutdown error: ${error.message}`)).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
}

if (require.main === module) main().catch(error => { console.error(`${BRAND}: startup failed: ${error.message}`); process.exitCode = 1; });
module.exports = { BRAND, PairingManager, createApp, boundedDiagnostic, savedRemoteSessionId, CODE_PATTERNS };
