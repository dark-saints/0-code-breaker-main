'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

require('./auth-preflight');
require('./patch-browser-label');

const BRAND = '𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ';
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 5000);
const DATA_DIR = path.resolve(process.env.CODE_BREAKER_DATA_DIR || process.env.DATA_DIR || path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'pairing', 'sessions.json');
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
const TERMINAL = new Set(['failed', 'expired', 'rate_limited']);

function maskNumber(number) {
  return !number ? 'Saved session' : number.length < 7 ? '••••' : number.slice(0, 3) + '••••' + number.slice(-3);
}
function publicSession(session, includeDiagnostics = false, exposeCode = true) {
  const value = {
    id: session.id, number: maskNumber(session.number), state: session.state,
    code: exposeCode ? session.code || null : null, error: session.error || null,
    createdAt: session.createdAt, codeIssuedAt: session.codeIssuedAt || null,
    expiresAt: session.expiresAt || null, connectedAt: session.connectedAt || null,
    retryAt: session.retryAt || null,
    retryAfterSeconds: session.retryAt ? Math.max(0, Math.ceil((session.retryAt - Date.now()) / 1000)) : 0,
    credentialsDirectoryReady: session.credentialsDirectoryReady,
  };
  if (includeDiagnostics) value.diagnostics = session.logLines.slice(-25).map(item => item.message);
  return value;
}
function atomicJson(filename, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode });
  fs.renameSync(temporary, filename);
}
function savedRemoteSessionId(cwd) {
  if (process.env.SESSION_ID && process.env.SESSION_ID.trim()) return process.env.SESSION_ID.trim();
  try {
    const env = fs.readFileSync(path.join(cwd, '.env'), 'utf8');
    const match = /^\s*SESSION_ID\s*=\s*(.*)$/m.exec(env);
    return match ? match[1].trim().replace(/^['"]|['"]$/g, '').slice(0, 16384) : '';
  } catch { return ''; }
}
function stopChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.codeBreakerProcessGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* It may already have exited. */ }
}
function boundedDiagnostic(value) {
  return String(value).slice(0, 700)
    .replace(/\b\d{8,15}\b/g, '[phone redacted]')
    .replace(/(?<![A-Za-z0-9])[A-Z0-9]{4}-[A-Z0-9]{4}(?![A-Za-z0-9])/gi, '[pairing code redacted]')
    .replace(/((?:token|password|secret|apikey|api_key|session_id)\s*[:=]\s*)\S+/gi, '$1[redacted]');
}

class PairingManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.now = options.now || Date.now;
    this.cwd = options.cwd || __dirname;
    this.entry = options.entry || process.env.BOT_ENTRY || path.join(this.cwd, 'index.js');
    this.dataDir = options.dataDir || DATA_DIR;
    this.stateFile = options.stateFile || path.join(this.dataDir, 'pairing', 'sessions.json');
    this.maxSessions = Math.max(1, Number(options.maxSessions || process.env.MAX_PAIRING_SESSIONS || 1));
    this.startTimeoutMs = options.startTimeoutMs || Number(process.env.PAIRING_START_TIMEOUT_MS || 120000);
    this.codeTtlMs = options.codeTtlMs || Number(process.env.PAIRING_CODE_TTL_MS || 300000);
    this.retentionMs = options.retentionMs || Number(process.env.PAIRING_RETENTION_MS || 86400000);
    this.cooldownMs = options.cooldownMs || Number(process.env.PAIRING_RATE_COOLDOWN_MS || 600000);
    this.autoResume = options.autoResume ?? process.env.AUTO_RESUME !== 'false';
    this.nextBotPort = Number(process.env.BOT_PORT || PORT + 1);
    this.sessions = new Map();
    this.byNumber = new Map();
    this.rateAttempts = new Map();
    this.cooldownUntil = 0;
    this.startedAt = this.now();
    this.persistenceError = null;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.load();
  }

  load() {
    let state = { sessions: [], cooldownUntil: 0 };
    try { state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') this.persistenceError = 'Saved pairing metadata is unreadable.'; }
    this.cooldownUntil = Math.max(0, Number(state.cooldownUntil) || 0);
    for (const row of Array.isArray(state.sessions) ? state.sessions.slice(-this.maxSessions) : []) {
      if (!row || typeof row.id !== 'string' || !/^[a-f0-9]{20}$/.test(row.id)) continue;
      const session = {
        ...row, child: null, buffer: '', logPending: '', logLines: [],
        state: row.state === 'connected' || row.state === 'active' ? 'offline' : ['rate_limited', 'failed', 'expired', 'offline'].includes(row.state) ? row.state : 'expired',
        error: row.state === 'active' || row.state === 'connected' ? 'The previous bot process stopped. Reconnecting a saved session is attempted on startup.' : row.error || 'The pairing session ended while the service was offline.',
        code: row.code || null, credentialsDirectoryReady: false,
        expiresAt: Number(row.expiresAt) || 0, retryAt: Number(row.retryAt) || 0,
      };
      if (session.state === 'expired' || session.state === 'failed') session.code = null;
      if (session.state === 'rate_limited') this.cooldownUntil = Math.max(this.cooldownUntil, session.retryAt);
      this.sessions.set(session.id, session);
      if (session.number) this.byNumber.set(session.number, session);
    }
    if (this.cooldownUntil > this.now()) this.log('Credential rate-limit cooldown restored; no new requests will be sent before it ends.');
  }

  log(message) { this.emit('log', boundedDiagnostic(message)); }

  save() {
    try {
      const sessions = [...this.sessions.values()].map(({ id, number, state, code, error, createdAt, codeIssuedAt, expiresAt, retryAt, connectedAt, authDir }) => ({
        id, number, state, code, error, createdAt, codeIssuedAt, expiresAt, retryAt, connectedAt, authDir,
      }));
      atomicJson(this.stateFile, { version: 1, cooldownUntil: this.cooldownUntil, sessions });
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = `Pairing metadata save failed (${error.code || 'error'}). Check data-directory permissions.`;
      this.log(this.persistenceError);
    }
  }

  cooldownError() {
    if (this.cooldownUntil <= this.now()) { this.cooldownUntil = 0; return null; }
    return `WhatsApp rate-limited pairing. Wait ${Math.ceil((this.cooldownUntil - this.now()) / 1000)} seconds before requesting another code. Existing credentials are retained.`;
  }

  create(number, options = {}) {
    const id = crypto.randomBytes(10).toString('hex');
    const botPort = this.nextBotPort;
    const firstPort = Number(process.env.BOT_PORT || PORT + 1);
    this.nextBotPort = botPort >= firstPort + 100 ? firstPort : botPort + 1;
    const authDir = options.authDir || path.join(this.dataDir, 'auth', crypto.createHash('sha256').update(number || `saved-${id}`).digest('hex').slice(0, 32));
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    fs.accessSync(authDir, fs.constants.R_OK | fs.constants.W_OK);
    const session = {
      id, number, state: 'starting', code: null, error: null, child: null,
      botPort,
      createdAt: this.now(), codeIssuedAt: null, expiresAt: null, retryAt: null,
      connectedAt: null, authDir, credentialsDirectoryReady: true,
      buffer: '', logPending: '', logLines: [], startTimer: null, codeTimer: null, killTimer: null,
    };
    this.sessions.set(id, session);
    if (number) this.byNumber.set(number, session);
    return session;
  }

  async resume() {
    if (!this.autoResume || [...this.sessions.values()].some(session => session.child)) return null;
    const remoteId = savedRemoteSessionId(this.cwd);
    const previous = [...this.sessions.values()].sort((a, b) => b.createdAt - a.createdAt)
      .find(session => session.state === 'offline');
    if (!remoteId && !previous) return null;
    if (this.cooldownError()) return null;
    try {
      const session = previous || this.create('', { authDir: path.join(this.dataDir, 'session') });
      this.launch(session, { SESSION_ID: remoteId || undefined });
      return session;
    } catch (error) {
      this.log(`Saved-session reconnect could not start: ${error.message}`);
      return null;
    }
  }

  launch(session, extraEnv = {}) {
    if (session.child) return session;
    const id = session.id;
    const env = {
      ...process.env, ...extraEnv, PAIRING_NUMBER: session.number,
      PORT: String(session.botPort),
      JUNE_SESSION_DIR: session.authDir, CODE_BREAKER_SESSION_DIR: session.authDir,
      FORCE_COLOR: '0', NO_COLOR: '1', BOT_PROCESS_ID: id,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${path.join(__dirname, 'auth-preflight.js')}`.trim(),
    };
    if (this.scenarioFile) env.FAKE_SCENARIO_FILE = this.scenarioFile;
    // Never delete SESSION_ID: an operator-provided remote credential is valid.
    if (!env.SESSION_ID) delete env.SESSION_ID;
    const child = spawn(process.execPath, [this.entry], {
      cwd: this.cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    child.codeBreakerProcessGroup = process.platform !== 'win32';
    session.child = child;
    session.state = 'starting';
    session.error = null;
    this.log(`${BRAND}: bot process started for ${maskNumber(session.number)}.`);
    const consume = chunk => {
      if (this.sessions.get(id) !== session) return;
      const output = chunk.toString('utf8').replace(ANSI, '');
      session.buffer = (session.buffer + output).slice(-32000);
      for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const safe = boundedDiagnostic(line);
        session.logLines.push({ at: this.now(), message: safe.slice(0, 400) });
        this.log(safe);
      }
      if (session.logLines.length > 60) session.logLines.splice(0, session.logLines.length - 60);
      if (session.state === 'connected' || TERMINAL.has(session.state)) return;
      // A remote auth store can restore an existing WhatsApp connection without
      // ever printing a pairing code. Detect it before interpreting errors.
      if (CONNECTED.test(output)) {
        this.connected(session);
        return;
      }
      if (RATE_LIMITED.test(output)) {
        this.rateLimited(session, output);
        return;
      }
      if (session.state === 'starting' || session.state === 'waiting') {
        for (const pattern of CODE_PATTERNS) {
          const match = session.buffer.match(pattern);
          if (!match) continue;
          session.code = `${match[1]}-${match[2]}`.toUpperCase();
          session.codeIssuedAt = this.now();
          session.expiresAt = this.now() + this.codeTtlMs;
          session.state = 'waiting';
          session.error = null;
          clearTimeout(session.startTimer);
          session.startTimer = null;
          clearTimeout(session.codeTimer);
          session.codeTimer = setTimeout(() => this.expired(session), this.codeTtlMs);
          session.codeTimer.unref?.();
          session.buffer = '';
          this.log('Actual WhatsApp pairing code received. It expires in 5 minutes; enter it in Linked devices.');
          this.save();
          break;
        }
      }
      if (FAILURE.test(output) && (session.state === 'starting' || session.state === 'waiting')) {
        this.failed(session, boundedDiagnostic(output));
      }
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.on('error', error => {
      if (this.sessions.get(id) === session) this.failed(session, `Bot process could not start: ${error.message}`);
    });
    child.on('close', (code, signal) => {
      clearTimeout(session.startTimer);
      clearTimeout(session.codeTimer);
      clearTimeout(session.killTimer);
      session.startTimer = session.codeTimer = session.killTimer = null;
      session.child = null;
      if (this.sessions.get(id) !== session) return;
      if (session.state === 'connected') {
        session.state = 'offline';
        session.error = 'The bot process stopped after connecting. Saved credentials are retained.';
      } else if (session.state === 'starting' || session.state === 'waiting') {
        this.failed(session, `The bot stopped before linking (exit ${code ?? signal ?? 'unknown'}). No successful connection was reported.`);
      }
      this.save();
      this.emit('update', session);
    });
    session.startTimer = setTimeout(() => {
      if (session.state === 'starting') this.failed(session, 'No real WhatsApp pairing code was received within 120 seconds. Check the startup diagnostics. No connection is claimed.');
    }, this.startTimeoutMs);
    session.startTimer.unref?.();
    this.save();
    return session;
  }

  connected(session) {
    session.state = 'connected';
    session.code = null;
    session.error = null;
    session.connectedAt = this.now();
    clearTimeout(session.startTimer);
    clearTimeout(session.codeTimer);
    clearTimeout(session.killTimer);
    session.startTimer = session.codeTimer = null;
    this.log(`${BRAND}: WhatsApp reported a successful connection. Credentials are saved in the persistent data directory.`);
    this.save();
    this.emit('update', session);
  }

  rateLimited(session, output) {
    clearTimeout(session.startTimer);
    clearTimeout(session.codeTimer);
    session.startTimer = session.codeTimer = null;
    session.code = null;
    const count = (this.rateAttempts.get(session.number) || 0) + 1;
    this.rateAttempts.set(session.number, count);
    const explicit = /(?:retry[\s_-]*after|try\s+again\s+in)\s*[:=]?\s*(\d+)\s*(seconds?|minutes?|s\b|m\b)?/i.exec(output);
    let delay = Math.min(this.cooldownMs * 2 ** Math.min(count - 1, 5), 21600000);
    if (explicit) {
      delay = Math.max(60000, Number(explicit[1]) * (/min|m\b/i.test(explicit[2] || '') ? 60000 : 1000));
      delay = Math.min(delay, 21600000);
    }
    session.retryAt = this.now() + delay;
    this.cooldownUntil = Math.max(this.cooldownUntil, session.retryAt);
    session.state = 'rate_limited';
    session.error = `Pairing code request failed: rate-overlimit. WhatsApp must cool down before another request. Retry after ${Math.ceil(delay / 1000)} seconds. No connection is claimed.`;
    this.log(session.error);
    this.stop(session);
    this.save();
    this.emit('update', session);
  }

  failed(session, message) {
    if (session.state === 'connected' || TERMINAL.has(session.state)) return;
    session.state = 'failed';
    session.code = null;
    session.error = boundedDiagnostic(message) || 'Pairing failed. No successful connection was reported.';
    clearTimeout(session.startTimer);
    clearTimeout(session.codeTimer);
    session.startTimer = session.codeTimer = null;
    this.stop(session);
    this.save();
    this.emit('update', session);
  }

  expired(session) {
    if (session.state !== 'waiting') return;
    session.state = 'expired';
    session.code = null;
    session.error = 'The pairing code expired. Request a new code; no connection is claimed.';
    this.stop(session);
    this.save();
    this.emit('update', session);
  }

  stop(session) {
    stopChild(session.child);
    if (session.child && !session.killTimer) {
      session.killTimer = setTimeout(() => stopChild(session.child, 'SIGKILL'), 5000);
      session.killTimer.unref?.();
    }
  }

  pair(number) {
    const cooldown = this.cooldownError();
    if (cooldown) return { status: 429, error: cooldown, retryAt: this.cooldownUntil };
    const existing = this.byNumber.get(number);
    if (existing && !['failed', 'expired'].includes(existing.state)) {
      return { status: 409, error: 'A pairing session already exists for this number. Use the existing code or wait for it to finish.', session: existing };
    }
    if ([...this.sessions.values()].some(session => session.child)) {
      return { status: 503, error: 'Another bot session is already running. Wait for it to finish before requesting a new number.' };
    }
    if (existing) this.sessions.delete(existing.id);
    const session = this.create(number);
    try { this.launch(session); }
    catch (error) {
      this.failed(session, `Credentials directory or bot startup failed: ${error.message}`);
      return { status: 500, error: session.error };
    }
    return { status: 202, session };
  }

  status(id) { return this.sessions.get(id); }

  dashboard() {
    const counts = { connected: 0, pairing: 0, rateLimited: 0, expired: 0, failed: 0, disconnected: 0 };
    const rows = [...this.sessions.values()].map(session => {
      if (session.state === 'connected') counts.connected++;
      else if (session.state === 'starting' || session.state === 'waiting') counts.pairing++;
      else if (session.state === 'rate_limited') counts.rateLimited++;
      else if (session.state === 'expired') counts.expired++;
      else if (session.state === 'offline') counts.disconnected++;
      else counts.failed++;
      return publicSession(session, false, false);
    }).sort((a, b) => b.createdAt - a.createdAt);
    return {
      brand: BRAND, counts, sessions: rows.slice(0, 20),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      uptimeSeconds: Math.floor((this.now() - this.startedAt) / 1000),
      persistence: this.persistenceError ? 'error' : 'enabled', persistenceError: this.persistenceError,
      botProcesses: [...this.sessions.values()].filter(session => session.child).length,
      maxSessions: this.maxSessions,
      rateLimitRetryAfterSeconds: this.cooldownError() ? Math.ceil((this.cooldownUntil - this.now()) / 1000) : 0,
    };
  }

  prune() {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, session] of this.sessions) {
      if (TERMINAL.has(session.state) && !session.child && session.createdAt < cutoff) {
        if (session.state === 'rate_limited' && session.retryAt > this.now()) continue;
        this.sessions.delete(id);
        if (this.byNumber.get(session.number) === session) this.byNumber.delete(session.number);
      }
    }
    this.save();
  }

  shutdown() {
    for (const session of this.sessions.values()) {
      clearTimeout(session.startTimer);
      clearTimeout(session.codeTimer);
      clearTimeout(session.killTimer);
      stopChild(session.child);
      if (session.state === 'starting' || session.state === 'waiting') {
        session.state = 'offline';
        session.code = null;
        session.error = 'The pairing service stopped. Retry after it is online.';
      }
    }
    this.save();
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store, max-age=0', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
function json(res, status, body) { return send(res, status, JSON.stringify(body)); }

function createApp(manager) {
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname; }
    catch { return json(res, 400, { error: 'Invalid request URL.' }); }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/pair')) return send(res, 200, PAGE, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/health') return json(res, 200, { status: 'ok', brand: BRAND, ...manager.dashboard().counts });
    if (req.method === 'GET' && pathname === '/api/dashboard') return json(res, 200, manager.dashboard());
    const match = pathname.match(/^\/api\/session\/([a-f0-9]{20})$/i);
    if (req.method === 'GET' && match) {
      const session = manager.status(match[1].toLowerCase());
      return session ? json(res, 200, publicSession(session, true)) : json(res, 404, { state: 'unknown', error: 'Session not found. Generate a new code.' });
    }
    if (req.method !== 'POST' || !['/pair', '/api/pair'].includes(pathname)) return json(res, 404, { error: 'Not found.' });
    let raw = '';
    let tooLarge = false;
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 2048 && !tooLarge) { tooLarge = true; json(res, 413, { error: 'Request is too large.' }); req.destroy(); }
    });
    req.on('end', () => {
      if (tooLarge) return;
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'Invalid request data.' }); }
      const number = String(body.number || '').replace(/\D/g, '');
      if (number.length < 8 || number.length > 15 || number.startsWith('0')) return json(res, 400, { error: 'Enter the full WhatsApp number with country code, digits only.' });
      const result = manager.pair(number);
      if (result.retryAt) res.setHeader('Retry-After', String(Math.ceil((result.retryAt - Date.now()) / 1000)));
      const { status, error, session, retryAt } = result;
      return json(res, status, { error, session: session?.id, state: session?.state, code: session?.code || null, retryAt, ...(session ? { retryAfterSeconds: publicSession(session).retryAfterSeconds } : {}) });
    });
  });
  return server;
}

async function main() {
  let manager;
  try { manager = new PairingManager(); }
  catch (error) { console.error(`${BRAND}: data directory initialization failed: ${error.message}`); process.exitCode = 1; return; }
  manager.on('log', message => console.log(`[${BRAND}] ${message}`));
  const server = createApp(manager);
  const pruneTimer = setInterval(() => manager.prune(), 60000);
  pruneTimer.unref?.();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`${BRAND} pairing service listening on port ${PORT}; persistent data: ${DATA_DIR}`);
    manager.resume().catch(error => console.error(`${BRAND}: saved-session reconnect failed: ${error.message}`));
  });
  server.on('error', error => { console.error(`${BRAND}: web server error: ${error.message}`); process.exitCode = 1; });
  const shutdown = () => {
    clearInterval(pruneTimer);
    manager.shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 6000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) main().catch(error => { console.error(`${BRAND}: startup failed: ${error.message}`); process.exitCode = 1; });
module.exports = { BRAND, PairingManager, createApp, boundedDiagnostic, savedRemoteSessionId, CODE_PATTERNS };
