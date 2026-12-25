'use strict';

// Independent from the production bot's remote-store tables and session format.
// One encrypted value per instance keeps Postgres connection and table usage low.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const MAX_AUTH_BYTES = 16 * 1024 * 1024;
const MAX_RUNTIME_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 24 * 1024 * 1024;
const TABLE = 'code_breaker_instances';

class StorageConflict extends Error {
  constructor() { super('Persistent instance state changed concurrently. Reload and retry.'); this.code = 'STORAGE_CONFLICT'; }
}

function encryptionKey(options) {
  const supplied = options.encryptionKey || process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (supplied) return crypto.createHash('sha256').update(String(supplied)).digest();
  if (options.dataDir) {
    const filename = path.join(options.dataDir, '.encryption-key');
    try { return Buffer.from(fs.readFileSync(filename, 'utf8').trim(), 'hex'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const key = crypto.randomBytes(32);
      fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(filename, key.toString('hex'), { mode: 0o600, flag: 'wx' });
      return key;
    }
  }
  // The URL is a secret already. It stays in Heroku config, never in the DB.
  return crypto.createHash('sha256').update(`code-breaker-credentials:${options.databaseUrl}`).digest();
}

class PersistentStore {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || path.join(__dirname, 'data'));
    this.databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
    this.requestedBackend = options.backend || 'auto';
    this.required = options.required ?? (process.env.REQUIRE_PERSISTENT_STORAGE === 'false' ? false : process.env.REQUIRE_PERSISTENT_STORAGE === 'true' ? true : Boolean(process.env.DYNO));
    this.backend = this.requestedBackend === 'auto' ? (this.databaseUrl ? 'postgres' : (this.required ? 'unavailable' : 'local')) : this.requestedBackend;
    this.status = 'not_initialized';
    this.error = this.backend === 'unavailable'
      ? 'Persistent credential storage is required in production. Attach Heroku Postgres (Essential-0) or provide a persistent DATABASE_URL. The temporary Heroku dyno disk is not credential storage.'
      : null;
    this.ready = false;
    this.pool = null;
    this.localFile = path.join(this.dataDir, 'durable-store.json');
    this.queue = Promise.resolve();
    this.key = null;
    this.suppliedEncryptionKey = options.encryptionKey;
    this.memory = new Map();
    this.metrics = { writes: 0, bytes: 0, lastSavedAt: null };
  }

  async init() {
    if (this.ready) return this;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    if (this.backend === 'unavailable') return this;
    try {
      this.key = encryptionKey({ encryptionKey: this.suppliedEncryptionKey, dataDir: this.backend === 'local' ? this.dataDir : null, databaseUrl: this.databaseUrl });
      if (this.key.length !== 32) throw new Error('Encryption key must contain 32 bytes.');
      if (this.backend === 'postgres') {
        const { Pool } = require('pg');
        const url = new URL(this.databaseUrl);
        const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
        const noSsl = /[?&]sslmode=disable(?:&|$)/.test(this.databaseUrl);
        this.pool = new Pool({ connectionString: this.databaseUrl, max: 2, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
          ssl: local || noSsl ? false : { rejectUnauthorized: false } });
        this.pool.on('error', error => { this.error = `Postgres connection failed: ${error.code || 'connection error'}`; this.status = 'error'; });
        await this.pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision BIGINT NOT NULL DEFAULT 1, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      } else if (this.backend === 'memory') {
        // Tests only; this explicitly does NOT survive a process restart.
      } else if (this.backend === 'local') {
        try { for (const [key, row] of Object.entries(JSON.parse(fs.readFileSync(this.localFile, 'utf8')))) this.memory.set(key, row); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      } else throw new Error(`Unsupported persistent store backend: ${this.backend}`);
      this.ready = true; this.status = 'ready'; this.error = null;
    } catch (error) {
      this.ready = false; this.status = 'error';
      this.error = `Persistent storage initialization failed: ${error.code || 'storage error'}. Check DATABASE_URL and CREDENTIAL_ENCRYPTION_KEY. No new pairing is permitted.`;
      if (this.pool) await this.pool.end().catch(() => {}); this.pool = null;
    }
    return this;
  }

  encrypted(key, value) {
    if (value === null) return null;
    const plain = zlib.gzipSync(Buffer.from(JSON.stringify(value)), { level: 6 });
    if (plain.length > MAX_COMPRESSED_BYTES) throw Object.assign(new Error('Instance credential/runtime backup exceeds the 24 MB storage quota.'), { code: 'STORAGE_QUOTA' });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${TABLE}:${key}`));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return JSON.stringify({ version: 1, algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
  }

  decrypted(key, value) {
    if (value === null) return null;
    const envelope = typeof value === 'string' ? JSON.parse(value) : value;
    if (envelope.version !== 1) throw new Error('Unsupported durable-store version.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAAD(Buffer.from(`${TABLE}:${key}`));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plain = zlib.gunzipSync(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]));
    return JSON.parse(plain.toString('utf8'));
  }

  async get(key) {
    this.assertReady();
    let row;
    if (this.backend === 'postgres') row = (await this.pool.query(`SELECT value, revision::text AS revision FROM ${TABLE} WHERE key=$1`, [key])).rows[0];
    else row = this.memory.get(key);
    return row ? { value: this.decrypted(key, row.value), revision: Number(row.revision) } : { value: null, revision: 0 };
  }

  async list(prefix = 'instance:') {
    this.assertReady();
    if (this.backend === 'postgres') {
      const rows = (await this.pool.query(`SELECT key, value, revision::text AS revision FROM ${TABLE} WHERE key LIKE $1`, [prefix + '%'])).rows;
      return rows.map(row => ({ key: row.key, value: this.decrypted(row.key, row.value), revision: Number(row.revision) }));
    }
    return [...this.memory.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, row]) => ({ key, value: this.decrypted(key, row.value), revision: Number(row.revision) }));
  }

  // Serialized writes make repeated fs events coalesce instead of racing revisions.
  put(key, value, expectedRevision = null) {
    this.assertReady();
    const operation = this.queue.catch(() => {}).then(async () => {
      const encrypted = this.encrypted(key, value);
      if (this.backend === 'postgres') {
        const client = await this.pool.connect();
        try {
          await client.query('BEGIN');
          const current = await client.query(`SELECT revision::text AS revision FROM ${TABLE} WHERE key=$1 FOR UPDATE`, [key]);
          const revision = current.rows[0] ? Number(current.rows[0].revision) : 0;
          if (expectedRevision !== null && expectedRevision !== revision) throw new StorageConflict();
          await client.query(`INSERT INTO ${TABLE}(key,value,revision,updated_at) VALUES($1,$2,$3,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,revision=EXCLUDED.revision,updated_at=NOW()`, [key, encrypted, revision + 1]);
          await client.query('COMMIT');
          this.status = 'ready'; this.error = null;
          this.metrics.writes++; this.metrics.bytes += Buffer.byteLength(encrypted); this.metrics.lastSavedAt = Date.now();
          return revision + 1;
        } catch (error) { await client.query('ROLLBACK').catch(() => {}); this.markError(error); throw error; }
        finally { client.release(); }
      }
      const current = this.memory.get(key);
      const revision = current ? current.revision : 0;
      if (expectedRevision !== null && expectedRevision !== revision) throw new StorageConflict();
      this.memory.set(key, { value: encrypted, revision: revision + 1 });
      if (this.backend === 'local') {
        const temporary = `${this.localFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try { fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.memory)), { mode: 0o600 }); fs.renameSync(temporary, this.localFile); }
        catch (error) { fs.rmSync(temporary, { force: true }); this.markError(error); throw error; }
      }
      this.metrics.writes++; this.metrics.bytes += Buffer.byteLength(encrypted); this.metrics.lastSavedAt = Date.now();
      return revision + 1;
    });
    this.queue = operation;
    return operation;
  }

  async delete(key) {
    this.assertReady();
    const operation = this.queue.catch(() => {}).then(async () => {
      if (this.backend === 'postgres') await this.pool.query(`DELETE FROM ${TABLE} WHERE key=$1`, [key]);
      else {
        this.memory.delete(key);
        if (this.backend === 'local') { const temporary = `${this.localFile}.${process.pid}.tmp`; fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.memory)), { mode: 0o600 }); fs.renameSync(temporary, this.localFile); }
      }
    });
    this.queue = operation; return operation;
  }

  markError(error) { this.status = 'error'; this.error = `Persistent credential save failed (${error.code || 'storage error'}). Do not remove the bot; credentials remain in the last durable snapshot, but recent changes may not be saved.`; }
  assertReady() { if (!this.ready) throw new Error(this.error || 'Persistent storage is not ready.'); }
  async flush() { await this.queue; }
  async close() { await this.queue.catch(() => {}); if (this.pool) await this.pool.end(); }
  info() { return { backend: this.backend, status: this.status, error: this.error, ...this.metrics, encryption: 'AES-256-GCM', storageQuotaMb: 24 }; }
}

function extractRemoteSessionId(text) {
  const matches = [...String(text || '').matchAll(/^\s*SESSION_ID\s*=\s*(.*)$/mg)];
  return matches.length ? matches[matches.length - 1][1].trim().replace(/^['"]|['"]$/g, '').slice(0, 16384) : '';
}

function safeRelative(relative) {
  const normalized = path.posix.normalize(String(relative).replace(/\\/g, '/'));
  if (!normalized || normalized.startsWith('../') || path.posix.isAbsolute(normalized) || normalized === '..' || normalized.split('/').includes('..')) throw new Error('Unsafe instance backup path.');
  return normalized;
}

// Capture command-created DB/data files as well as auth. Never back up the bot's
// immutable command source, a symlink, socket, node_modules or temporary spool.
function snapshotInstance(session) {
  const files = {}; let bytes = 0; const warnings = [];
  function capture(filename, relative, maxBytes, counter) {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile()) return;
    counter.bytes += stat.size;
    if (counter.bytes > maxBytes) throw Object.assign(new Error(`Instance ${relative.split('/')[0]} backup exceeds its ${maxBytes / 1048576} MB quota.`), { code: 'STORAGE_QUOTA' });
    files[safeRelative(relative)] = { data: fs.readFileSync(filename).toString('base64'), mtimeMs: stat.mtimeMs };
  }
  function walk(directory, prefix, maxBytes, counter, ignored = new Set()) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name)) continue;
      const filename = path.join(directory, entry.name), relative = `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink() || entry.isSocket()) continue;
      try {
        if (entry.isDirectory()) walk(filename, relative, maxBytes, counter, ignored);
        else capture(filename, relative, maxBytes, counter);
      } catch (error) {
        if (error.code === 'STORAGE_QUOTA') throw error;
        warnings.push(`${prefix}: one file could not be backed up (${error.code || 'read error'}).`);
      }
    }
  }
  walk(session.authDir, 'auth', MAX_AUTH_BYTES, { bytes: 0 });
  walk(session.runtimeDir, 'runtime', MAX_RUNTIME_BYTES, { bytes: 0 }, new Set(['bot', 'tmp', '.env']));
  const envFile = path.join(session.cwd, '.env');
  let remoteSessionId = session.remoteSessionId || '';
  if (fs.existsSync(envFile)) { remoteSessionId = extractRemoteSessionId(fs.readFileSync(envFile, 'utf8')) || remoteSessionId; capture(envFile, '.env', MAX_AUTH_BYTES, { bytes: 0 }); }
  bytes = Object.values(files).reduce((sum, file) => sum + Buffer.byteLength(file.data), 0);
  return { version: 1, instanceId: session.id, capturedAt: Date.now(), generation: session.restoreGeneration || 1, remoteSessionId: remoteSessionId || null, files, bytes, warnings };
}

function restoreInstance(snapshot, session) {
  let restored = 0;
  for (const [relative, file] of Object.entries(snapshot.files || {})) {
    const clean = safeRelative(relative);
    const root = clean.startsWith('auth/') ? session.authDir : clean.startsWith('runtime/') ? session.runtimeDir : session.cwd;
    const filename = path.resolve(root, clean.startsWith('auth/') ? clean.slice(5) : clean.startsWith('runtime/') ? clean.slice(8) : clean);
    if (!filename.startsWith(path.resolve(root) + path.sep)) throw new Error('Unsafe backup path rejected during recovery.');
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    try { if (fs.lstatSync(filename).isSymbolicLink()) continue; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temporary = `${filename}.restore.${process.pid}.tmp`;
    fs.writeFileSync(temporary, Buffer.from(file.data, 'base64'), { mode: 0o600 }); fs.renameSync(temporary, filename); restored++;
  }
  if (snapshot.remoteSessionId) {
    const existing = fs.existsSync(path.join(session.cwd, '.env')) ? fs.readFileSync(path.join(session.cwd, '.env'), 'utf8') : '';
    const withoutSession = existing.replace(/^\s*SESSION_ID\s*=.*(?:\n|$)/gm, '');
    fs.writeFileSync(path.join(session.cwd, '.env'), `${withoutSession}SESSION_ID=${snapshot.remoteSessionId}\n`, { mode: 0o600 });
  }
  return restored;
}

module.exports = { PersistentStore, StorageConflict, snapshotInstance, restoreInstance, extractRemoteSessionId, encryptionKey, safeRelative, TABLE, MAX_AUTH_BYTES, MAX_RUNTIME_BYTES, MAX_COMPRESSED_BYTES };
