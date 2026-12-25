'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('Baileys gets the bot display name while the browser remains Chrome-compatible', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'code-breaker-browser-label-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const script = path.join(project, 'patch-browser-label.js');
  const socket = path.join(project, 'node_modules/@whiskeysockets/baileys/lib/Socket/index.js');
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'patch-browser-label.js'), script);
  fs.writeFileSync(socket, 'const newConfig = {\n        ...DEFAULT_CONNECTION_CONFIG,\n        ...config\n    };\n');

  const first = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const patched = fs.readFileSync(socket, 'utf8');
  assert.match(patched, /browser: \['𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ', 'Chrome', '20\.0\.04'\]/);
  assert.match(patched, /BOT_NAME_BROWSER_OVERRIDE/);

  fs.writeFileSync(socket, patched.replace(
    /browser: \['𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ', 'Chrome', '20\.0\.04'\]/,
    "browser: ['Chrome', 'Chrome', '20.0.04']",
  ));
  const upgrade = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(upgrade.status, 0, upgrade.stderr);
  const upgraded = fs.readFileSync(socket, 'utf8');
  assert.match(upgraded, /browser: \['𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ', 'Chrome', '20\.0\.04'\]/);

  const second = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(socket, 'utf8'), upgraded);
});
