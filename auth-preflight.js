'use strict';

// Baileys and the production auth store write keys into nested session folders.
// Ensure parent directories exist before every write, including the callback
// API used by the bundled bot. Keep this module dependency-free.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { fileURLToPath } = require('url');

const mkdirSync = fs.mkdirSync.bind(fs);
const mkdir = fsp.mkdir.bind(fsp);
const openSync = fs.openSync.bind(fs);
const existsSync = fs.existsSync.bind(fs);
const ready = new Map();

function targetPath(target) {
  if (target instanceof URL) return fileURLToPath(target);
  if (typeof target === 'string' || Buffer.isBuffer(target)) {
    return path.resolve(Buffer.isBuffer(target) ? target.toString() : target);
  }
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
  let pending = ready.get(parent);
  if (!pending) {
    pending = mkdir(parent, { recursive: true, mode: 0o700 }).catch(error => {
      ready.delete(parent);
      throw error;
    });
    ready.set(parent, pending);
  }
  return pending;
}

function preflightFile(target, mode = 0o600) {
  ensureSync(target);
  if (!existsSync(target)) {
    // Reserve the key path with an empty file if a library opens it r+.
    // Never truncate an existing credential or change its permissions.
    fs.closeSync(openSync(target, 'a', mode));
  }
}

const writeSyncOperations = new Set([
  'writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync',
  'symlinkSync', 'linkSync', 'openSync', 'mkdirSync',
]);
for (const name of writeSyncOperations) {
  const original = fs[name].bind(fs);
  fs[name] = function credentialDirectoryPreflight(...args) {
    if (name !== 'mkdirSync') ensureSync(args[0]);
    if (name === 'openSync' && typeof args[1] === 'string' && /[wa+]/.test(args[1])) {
      preflightFile(args[0]);
    }
    return original(...args);
  };
}

const callbackOperations = ['writeFile', 'appendFile', 'rename', 'copyFile', 'symlink', 'link', 'open'];
for (const name of callbackOperations) {
  const original = fs[name].bind(fs);
  fs[name] = function credentialDirectoryPreflight(...args) {
    const callback = args[args.length - 1];
    if (typeof callback !== 'function') return original(...args);
    ensure(args[0]).then(() => original(...args), error => process.nextTick(callback, error));
  };
}

for (const name of ['writeFile', 'appendFile', 'rename', 'copyFile', 'symlink', 'link', 'open']) {
  if (typeof fsp[name] !== 'function') continue;
  const original = fsp[name].bind(fsp);
  fsp[name] = async function credentialDirectoryPreflight(...args) {
    await ensure(args[0]);
    return original(...args);
  };
}

module.exports = { ensure, ensureSync, targetPath };
