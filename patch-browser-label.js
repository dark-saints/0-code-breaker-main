'use strict';

// The production bot's main source is obfuscated, so patch the installed
// Baileys socket configuration at startup instead of editing bot logic.
// WhatsApp may normalize the visible platform label on some clients.
const fs = require('fs');
const path = require('path');

// Baileys keeps the first browser field as the linked-device display name.
// Its pairing-code implementation falls back to a known platform when this
// field is custom, so the request remains WhatsApp-compatible.
const BROWSER_PLATFORM = 'Chrome';
const BROWSER_NAME = 'Chrome';
const BROWSER_VERSION = '20.0.04';
const candidates = [
  path.join(__dirname, 'node_modules/@whiskeysockets/baileys/lib/Socket/index.js'),
  path.join(__dirname, 'node_modules/junexbaileys/lib/Socket/index.js'),
];

for (const file of candidates) {
  if (!fs.existsSync(file)) continue;
  let source = fs.readFileSync(file, 'utf8');
  if (source.includes('BOT_NAME_BROWSER_OVERRIDE')) continue;

  const marker = 'const newConfig = {\n        ...DEFAULT_CONNECTION_CONFIG,\n        ...config\n    };';
  const replacement = `const newConfig = {\n        ...DEFAULT_CONNECTION_CONFIG,\n        ...config,\n        // BOT_NAME_BROWSER_OVERRIDE: WhatsApp-compatible browser identity\n        browser: ['${BROWSER_PLATFORM}', '${BROWSER_NAME}', '${BROWSER_VERSION}']\n    };`;
  if (!source.includes(marker)) {
    console.warn('[browser-label] Baileys socket layout was not recognized:', file);
    continue;
  }
  fs.writeFileSync(file, source.replace(marker, replacement));
  console.log('[browser-label] applied to', file);
}
