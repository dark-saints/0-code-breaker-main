'use strict';

// Test-only fixture. Production server.js never imports or executes this file.
// The strings below are deliberately synthetic test output, not live codes.
const fs = require('fs');
const path = require('path');

const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO_FILE, 'utf8'));
const manifest = path.join(path.dirname(process.env.FAKE_SCENARIO_FILE), 'fake-processes.jsonl');
function record(event) {
  fs.appendFileSync(manifest, `${JSON.stringify({ event, pid: process.pid, at: Date.now(), instanceId: process.env.BOT_PROCESS_ID,
    number: process.env.PAIRING_NUMBER, port: process.env.PORT, cwd: process.cwd(), home: process.env.HOME,
    sessionDir: process.env.CODE_BREAKER_SESSION_DIR, databaseDir: process.env.CODE_BREAKER_DB_DIR,
    databaseFile: process.env.CODE_BREAKER_DB_FILE, databaseBackupFile: process.env.CODE_BREAKER_DB_BACKUP_FILE,
    runtimeConfig: {
      rssWarnMb: process.env.CODE_BREAKER_RSS_WARN_MB,
      legacyRssWarnMb: process.env.JUNE_RSS_WARN_MB,
      maxStoredChats: process.env.CODE_BREAKER_MAX_STORED_CHATS,
      legacyMaxStoredChats: process.env.JUNE_MAX_STORED_CHATS,
      maxMediaMb: process.env.CODE_BREAKER_MAX_MEDIA_MB,
      legacyMaxMediaMb: process.env.JUNE_MAX_MEDIA_MB,
      hotReload: process.env.CODE_BREAKER_HOT_RELOAD,
      legacyHotReload: process.env.JUNE_HOT_RELOAD,
    },
    remoteSessionProvided: Boolean(process.env.SESSION_ID), remoteSessionId: process.env.SESSION_ID || null })}\n`);
}
record('started');
process.on('SIGTERM', () => { record('terminated'); process.exit(0); });
process.on('SIGINT', () => { record('interrupted'); process.exit(0); });

const id = process.env.BOT_PROCESS_ID;
fs.mkdirSync(path.join(process.cwd(), 'runtime-data'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), 'runtime-data', 'commands-state.json'), JSON.stringify({ owner: id }));
if (scenario.remoteHandlePrefix) process.env.SESSION_ID = `${scenario.remoteHandlePrefix}-${id}`;
if (process.env.SESSION_ID) fs.writeFileSync(path.join(process.cwd(), '.env'), `SESSION_ID=${process.env.SESSION_ID}\n`, { mode: 0o600 });
if (scenario.writeNestedCredentials) {
  const target = path.join(process.env.CODE_BREAKER_SESSION_DIR, 'nested', 'creds', 'key.json');
  fs.writeFileSync(target, JSON.stringify({ fixture: true, instanceId: id }), { mode: 0o600 });
  fs.writeFileSync(path.join(path.dirname(process.env.FAKE_SCENARIO_FILE), `nested-credentials-written-${id}`), target);
}
if (scenario.output) console.log(scenario.output);
if (scenario.code) setTimeout(() => console.log(`Pairing code: ${scenario.code}`), 20);
if (scenario.connected) setTimeout(() => console.log('Connection is open'), 60);
if (scenario.exit) setTimeout(() => process.exit(scenario.exit), 60);
if (scenario.keepAlive === false && !scenario.exit) process.exit(0);
if (scenario.keepAlive !== false && !scenario.exit) setInterval(() => {}, 1000);
