'use strict';

// The production bot's main source is obfuscated, so patch the installed
// Baileys socket configuration at startup instead of editing bot logic.
const fs = require('fs');
const path = require('path');

// Pairing-code requests use a known Chrome/macOS identity when this custom
// linked-device name is not recognized.
const BROWSER_PLATFORM = '𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ';
const BROWSER_NAME = 'Chrome';
const BROWSER_VERSION = '20.0.04';
const candidates = [
  path.join(__dirname, 'node_modules/@whiskeysockets/baileys/lib/Socket/index.js'),
];

for (const file of candidates) {
  if (!fs.existsSync(file)) continue;
  let source = fs.readFileSync(file, 'utf8');
  const marker = 'const newConfig = {\n        ...DEFAULT_CONNECTION_CONFIG,\n        ...config\n    };';
  const override = `// BOT_NAME_BROWSER_OVERRIDE: WhatsApp-compatible browser identity\n        browser: ['${BROWSER_PLATFORM}', '${BROWSER_NAME}', '${BROWSER_VERSION}']`;
  const replacement = `const newConfig = {\n        ...DEFAULT_CONNECTION_CONFIG,\n        ...config,\n        ${override}\n    };`;
  const existingOverride = /\/\/ BOT_NAME_BROWSER_OVERRIDE:[^\r\n]*\r?\n\s*browser:\s*\[[^\]]*\]/;
  if (source.includes('BOT_NAME_BROWSER_OVERRIDE')) {
    if (!existingOverride.test(source)) {
      console.warn('[browser-label] existing override layout was not recognized:', file);
      continue;
    }
    const updated = source.replace(existingOverride, override);
    if (updated !== source) {
      fs.writeFileSync(file, updated);
      console.log('[browser-label] updated to bot name in', file);
    }
    continue;
  }
  if (!source.includes(marker)) {
    console.warn('[browser-label] Baileys socket layout was not recognized:', file);
    continue;
  }
  fs.writeFileSync(file, source.replace(marker, replacement));
  console.log('[browser-label] applied to', file);
}
