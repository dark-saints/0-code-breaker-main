'use strict';

// Baileys and the production auth store write keys into nested session folders.
// Ensure parents exist before every write and stream successful changes to the
// supervisor's instance-scoped durable backup. Keep this module dependency-free.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const { fileURLToPath } = require('url');

const ORIGINAL = Symbol.for('code-breaker.original-fs');
const originalFs = fs[ORIGINAL] || Object.fromEntries(Object.entries(fs).filter(([, value]) => typeof value === 'function').map(([name, value]) => [name, value.bind(fs)]));
Object.defineProperty(fs, ORIGINAL, { value: originalFs });
const mkdirSync = originalFs.mkdirSync;
const mkdir = fsp.mkdir.bind(fsp);
const openSync = originalFs.openSync;
const existsSync = originalFs.existsSync;
const ready = new Map();
const credentialRoot = process.env.CODE_BREAKER_CREDENTIAL_ROOT ? path.resolve(process.env.CODE_BREAKER_CREDENTIAL_ROOT) : '';
const supervisorPort = Number(process.env.CODE_BREAKER_SUPERVISOR_PORT || 0);
const instanceId = process.env.BOT_PROCESS_ID || '';
const hookToken = process.env.CODE_BREAKER_CREDENTIAL_TOKEN || '';
const changedPaths = new Set();
let pending = null;
let lastError = null;
let successfulChanges = 0;

function targetPath(target) {
  if (target instanceof URL) return fileURLToPath(target);
  if (typeof target === 'string' || Buffer.isBuffer(target)) return path.resolve(Buffer.isBuffer(target) ? target.toString() : target);
  return null;
}

function ensureSync(target) {
  const filename = targetPath(target);
  if (!filename) return;
  const parent = path.dirname(filename);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
}

function ensure(target) {
  const filename = targetPath(target);
  if (!filename) return Promise.resolve();
  const parent = path.dirname(filename);
  let task = ready.get(parent);
  if (!task) {
    task = mkdir(parent, { recursive: true, mode: 0o700 }).catch(error => { ready.delete(parent); throw error; });
    ready.set(parent, task);
  }
  return task;
}

function preflightFile(target, mode = 0o600) {
  ensureSync(target);
  if (!existsSync(target)) {
    // Reserve a key path if a library opens it r+. Never truncate credentials.
    originalFs.closeSync(openSync(target, 'a', mode));
  }
}

function recordChange(target) {
  if (!credentialRoot || !supervisorPort || !hookToken || !/^[a-f0-9]{20}$/.test(instanceId)) return;
  const filename = targetPath(target);
  if (!filename) return;
  const relative = path.relative(credentialRoot, filename);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  if (relative.split(path.sep).includes('bot') || relative.includes('.restore.')) return;
  changedPaths.add(relative);
  if (pending) return;
  pending = setTimeout(flushChanges, 200);
  pending.unref?.();
}

function flushChanges() {
  if (pending) clearTimeout(pending);
  pending = null;
  if (!changedPaths.size) return;
  const count = changedPaths.size;
  changedPaths.clear();
  const body = Buffer.from(JSON.stringify({ count }));
  const req = http.request({ host: '127.0.0.1', port: supervisorPort, path: `/api/internal/credentials/${instanceId}`,
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Authorization: `Bearer ${hookToken}` } }, res => {
    res.resume();
    if (res.statusCode !== 200) { lastError = `Durable backup hook returned HTTP ${res.statusCode}. The supervisor will retry on process exit.`; if (pending === null) { pending = setTimeout(flushChanges, 5000); pending.unref?.(); } }
    else { successfulChanges += count; lastError = null; }
  });
  req.setTimeout(10000, () => req.destroy(new Error('Durable backup hook timed out.')));
  req.on('error', error => {
    lastError = error.message;
    if (process.env.CODE_BREAKER_HOOK_DEBUG === 'true') console.error(`Durable credential hook: ${error.code || 'network error'}`);
    // Never keep the bot alive merely to retry a backup. Exit snapshots still run.
    changedPaths.clear();
  });
  req.end(body);
}

function preflightResult(target) { try { ensureSync(target); recordChange(target); } catch (error) { throw error; } }
function changedResult(...targets) { for (const target of targets) recordChange(target); }

const writeSyncOperations = new Set(['writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'openSync', 'mkdirSync', 'rmSync', 'unlinkSync']);
for (const name of writeSyncOperations) {
  const original = originalFs[name];
  fs[name] = function credentialDirectoryPreflight(...args) {
    if (name !== 'mkdirSync') preflightResult(args[0]);
    if (name === 'openSync' && typeof args[1] === 'string' && /[wa+]/.test(args[1])) preflightFile(args[0]);
    const result = original(...args);
    if (!['openSync', 'mkdirSync'].includes(name)) changedResult(...args);
    return result;
  };
}

const callbackOperations = ['writeFile', 'appendFile', 'rename', 'copyFile', 'symlink', 'link', 'open', 'rm', 'unlink'];
for (const name of callbackOperations) {
  const original = originalFs[name];
  fs[name] = function credentialDirectoryPreflight(...args) {
    const callback = args[args.length - 1];
    if (typeof callback !== 'function') return original(...args);
    ensure(args[0]).then(() => original(...args.map((value, index) => index === args.length - 1
      ? function credentialCallback(error, ...result) { if (!error && !['open'].includes(name)) changedResult(...args); return callback(error, ...result); }
      : value)), error => process.nextTick(callback, error));
  };
}

for (const name of callbackOperations) {
  if (typeof fsp[name] !== 'function') continue;
  const original = fsp[name].bind(fsp);
  fsp[name] = async function credentialDirectoryPreflight(...args) {
    await ensure(args[0]);
    const result = await original(...args);
    if (name !== 'open') changedResult(...args);
    return result;
  };
}

module.exports = { ensure, ensureSync, targetPath, recordChange, flushChanges, ORIGINAL, hookStatus: () => ({ enabled: Boolean(credentialRoot), successfulChanges, lastError }) };
