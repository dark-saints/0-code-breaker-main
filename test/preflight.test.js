'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { ensure, ensureSync, targetPath } = require('../auth-preflight');

test('credential preflight creates parent directories for sync, callback and promise writes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-preflight-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, 'one', 'two', 'key.json');
  const b = path.join(root, 'callback', 'nested', 'key.json');
  const c = path.join(root, 'promise', 'nested', 'key.json');
  ensureSync(a);
  fs.writeFileSync(a, '{"sync":true}', { mode: 0o600 });
  await promisify(fs.writeFile)(b, '{"callback":true}', { mode: 0o600 });
  await fs.promises.writeFile(c, '{"promise":true}', { mode: 0o600 });
  assert.equal(JSON.parse(fs.readFileSync(a, 'utf8')).sync, true);
  assert.equal(JSON.parse(fs.readFileSync(b, 'utf8')).callback, true);
  assert.equal(JSON.parse(fs.readFileSync(c, 'utf8')).promise, true);
  assert.equal(fs.statSync(c).mode & 0o777, 0o600);
});

test('credential writes can be reserved with append/open and atomic rename', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-preflight-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'new-auth', 'keys');
  await ensure(directory);
  const key = path.join(directory, 'creds.json');
  fs.appendFileSync(key, '{"a":1}', { mode: 0o600 });
  const descriptor = fs.openSync(key, 'r+');
  fs.closeSync(descriptor);
  const temporary = path.join(directory, 'temporary.json');
  fs.writeFileSync(temporary, '{"b":2}');
  fs.renameSync(temporary, key);
  assert.equal(fs.readFileSync(key, 'utf8'), '{"b":2}');
});

test('URL targets are supported and file descriptors are not treated as paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-preflight-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const url = new URL('file://' + path.join(root, 'url', 'nested', 'key.json'));
  assert.equal(targetPath(url), url.pathname);
  await fs.promises.writeFile(url, '{}');
  assert.ok(fs.existsSync(url));
  assert.equal(targetPath(3), null);
  await ensure(3);
});
