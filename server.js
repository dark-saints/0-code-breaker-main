'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// Apply the supported branded linked-device identity before the bot starts.
require('./patch-browser-label');

const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 5000);
const BOT_PORT = Number(process.env.BOT_PORT || (PORT + 1));
const BOT_ENTRY = path.join(__dirname, 'index.js');
const CODE_TIMEOUT_MS = 90_000;
const RETENTION_MS = 30 * 60_000;
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CODE_PATTERNS = [
  /pairing(?:\s|-)?code(?:\s+generated)?\s*[:：=]?\s*([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})/i,
  /code\s+for\s+phone(?:\s+number)?\s*[:：=]?\s*([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})/i,
  /["']?(?:pairingCode|pairing_code)["']?\s*[:=]\s*["']?([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})/i,
  /(?:^|\s)code\s*[:：=]\s*([A-Z0-9]{4})[\s-]?([A-Z0-9]{4})(?:\s|$)/i,
];
const CONNECTED = /(connection\s+is\s+open|connection\s+opened|whatsapp\s+connected|connected\s+to\s+whatsapp|bot\s+is\s+online|logged\s+in\s+successfully)/i;
const page = fs.readFileSync(path.join(__dirname, 'pairing.html'), 'utf8');

const sessions = new Map();
let nextBotPort = BOT_PORT;
const startedAt = Date.now();

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function json(res, status, value) {
  return send(res, status, JSON.stringify(value));
}
function maskNumber(number) {
  return number.length < 7 ? '••••' : number.slice(0, 3) + '••••' + number.slice(-3);
}
function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch {}
  const killTimer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
  }, 5000);
  killTimer.unref?.();
}
function scheduleCleanup(session) {
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
  session.cleanupTimer = setTimeout(() => {
    if (session.state === 'active') return;
    stopChild(session.child);
    sessions.delete(session.id);
  }, RETENTION_MS);
  session.cleanupTimer.unref?.();
}
function setFailed(session, message) {
  if (session.state === 'active') return;
  session.state = 'failed';
  session.error = message;
  if (session.codeTimer) clearTimeout(session.codeTimer);
  scheduleCleanup(session);
  stopChild(session.child);
}
function startPairing(number) {
  const id = crypto.randomBytes(8).toString('hex');
  const botPort = nextBotPort++;
  if (nextBotPort > BOT_PORT + 1000) nextBotPort = BOT_PORT;

  const session = {
    id, number, botPort, state: 'starting', code: null, error: null,
    child: null, createdAt: Date.now(), cleanupTimer: null, codeTimer: null,
    buffer: '', logLines: [], logPending: '',
  };
  sessions.set(id, session);

  const env = { ...process.env, PAIRING_NUMBER: number, PORT: String(botPort), FORCE_COLOR: '0', NO_COLOR: '1' };
  delete env.SESSION_ID;

  const child = spawn(process.execPath, [BOT_ENTRY], {
    cwd: __dirname,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  session.child = child;

  const consume = chunk => {
    process.stdout.write(chunk);
    const output = chunk.toString('utf8').replace(ANSI, '');
    session.buffer = (session.buffer + output).slice(-16000);

    // Keep a small, redacted diagnostic tail so failures can be inspected
    // from the pairing page even when Heroku CLI logs are unavailable.
    const safeOutput = output
      .replace(/\b\d{8,15}\b/g, '[phone redacted]')
      .replace(/\b[A-Z0-9]{4}[\s-]?[A-Z0-9]{4}\b/gi, '[pairing code redacted]')
      .replace(/(token|password|secret|apikey|api_key)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]');
    session.logPending += safeOutput;
    const parts = session.logPending.split(/\r?\n/);
    session.logPending = parts.pop() || '';
    for (const line of parts) {
      const clean = line.trim();
      if (clean) session.logLines.push({ at: Date.now(), message: clean.slice(0, 400) });
    }
    if (session.logLines.length > 35) session.logLines.splice(0, session.logLines.length - 35);

    if (session.state === 'starting') {
      for (const pattern of CODE_PATTERNS) {
        const match = session.buffer.match(pattern);
        if (match) {
          session.code = `${match[1]}-${match[2]}`.toUpperCase();
          session.state = 'waiting';
          clearTimeout(session.codeTimer);
          session.codeTimer = null;
          session.buffer = '';
          break;
        }
      }
    }
    if ((session.state === 'waiting' || session.state === 'starting') && CONNECTED.test(session.buffer + output)) {
      session.state = 'active';
      session.error = null;
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
      if (session.codeTimer) clearTimeout(session.codeTimer);
      session.codeTimer = null;
    }
  };

  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', error => setFailed(session, `Bot process could not start: ${error.message}`));
  child.on('exit', (code, signal) => {
    if (session.codeTimer) clearTimeout(session.codeTimer);
    if (session.state === 'active') {
      session.state = 'disconnected';
      session.error = 'The bot process stopped after connecting.';
    } else if (session.state === 'starting' || session.state === 'waiting') {
      session.state = 'failed';
      session.error = `The bot process stopped before linking (exit ${code ?? signal ?? 'unknown'}).`;
    }
    if (session.state !== 'active') scheduleCleanup(session);
  });

  session.codeTimer = setTimeout(() => {
    if (session.state === 'starting') {
      setFailed(session, 'No pairing code was detected from the bot within 90 seconds. Check the Heroku logs for the bot startup error.');
    }
  }, CODE_TIMEOUT_MS);
  session.codeTimer.unref?.();
  return session;
}

function dashboard() {
  const counts = { connected: 0, connecting: 0, failed: 0 };
  const rows = [];
  for (const s of sessions.values()) {
    if (s.state === 'active') counts.connected++;
    else if (s.state === 'starting' || s.state === 'waiting') counts.connecting++;
    else counts.failed++;
    rows.push({
      number: maskNumber(s.number),
      state: s.state,
      code: s.code,
      createdAt: s.createdAt,
    });
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return {
    counts,
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    sessions: rows.slice(0, 20),
  };
}

const server = http.createServer((req, res) => {
  let requestPath;
  try { requestPath = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname; }
  catch { return json(res, 400, { error: 'Invalid request URL.' }); }

  if (req.method === 'GET' && (requestPath === '/' || requestPath === '/pair')) {
    return send(res, 200, page, 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && requestPath === '/health') {
    return json(res, 200, { status: 'ok', ...dashboard().counts });
  }
  if (req.method === 'GET' && requestPath === '/api/dashboard') {
    return json(res, 200, dashboard());
  }
  const statusMatch = requestPath.match(/^\/api\/session\/([a-f0-9]{16})$/i);
  if (req.method === 'GET' && statusMatch) {
    const session = sessions.get(statusMatch[1].toLowerCase());
    if (!session) return json(res, 404, { state: 'unknown', error: 'Session not found. Generate a new code.' });
    return json(res, 200, {
      state: session.state,
      code: session.code,
      error: session.error,
      diagnostics: session.logLines.slice(-25).map(item => item.message),
    });
  }

  if (req.method !== 'POST' || !['/pair', '/api/pair'].includes(requestPath)) {
    return json(res, 404, { error: 'Not found.' });
  }

  let raw = '';
  req.on('data', chunk => {
    raw += chunk;
    if (raw.length > 2048) {
      json(res, 413, { error: 'Request is too large.' });
      req.destroy();
    }
  });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(raw || '{}'); }
    catch { return json(res, 400, { error: 'Invalid request data.' }); }

    const number = String(body.number || '').replace(/\D/g, '');
    if (number.length < 8 || number.length > 15 || number.startsWith('0')) {
      return json(res, 400, { error: 'Enter the full WhatsApp number with country code, digits only.' });
    }

    try {
      const session = startPairing(number);
      // Return immediately; the page polls for the real code instead of waiting
      // for a long-running HTTP request to finish.
      return json(res, 202, { session: session.id, state: session.state });
    } catch (error) {
      return json(res, 500, { error: `Could not start the bot: ${error.message}` });
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`CODE BREAKER pairing service listening on port ${PORT}`);
});
server.on('error', error => {
  console.error('Pairing web server error:', error);
  process.exitCode = 1;
});
process.on('uncaughtException', error => console.error('Uncaught exception:', error));
process.on('unhandledRejection', error => console.error('Unhandled rejection:', error));
