# 𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ

A WhatsApp MD-style multi-command bot built on Baileys, with a dark, mobile-first pairing website and a persistent pairing dashboard.

## Pair a device

Start the service with `npm start`. Open the deployed application at `/` or `/pair`, enter the full international WhatsApp number **without `+` or a leading zero**, and tap **Generate code**.

In WhatsApp open **Settings → Linked devices → Link with phone number instead** and enter the real code shown by the website. The site displays only codes returned by the bot; it never fabricates a code. Codes expire after five minutes. A connection is reported only after WhatsApp reports a successful login/connection.

The existing bot startup, command handlers, plugins, dependency package names, authentication flow and configuration variables are preserved. The internal June-prefixed library identifiers and `JUNE_*` configuration aliases remain for compatibility with the production bot; renaming them would break imports and existing deployments. All user-facing project branding uses the official name.

## Pairing reliability

- Credential directories exist before the bot launches. Filesystem write preflight also creates missing parent directories before Baileys saves keys, including the bundled bot's asynchronous auth-store writes.
- `JUNE_SESSION_DIR` and `CODE_BREAKER_SESSION_DIR` point the bot at a stable per-attempt directory under the data directory. Operator-provided `SESSION_ID` values are retained, not deleted.
- One active bot process is allowed by default (`MAX_PAIRING_SESSIONS=1`). A second request for the same phone attaches to its existing session; another running phone is rejected until the first finishes. Configure a higher limit only when the deployment has enough memory.
- `rate-overlimit` and HTTP 429 output enter an explicit rate-limited state. No automatic retry storm is generated. The dashboard exposes the retry time; a default ten-minute cooldown grows for repeated rate-limit responses. An explicit `Retry-After` value is respected with a 60-second safety minimum.
- Failed, disconnected, expired and offline sessions have distinct dashboard counts. A process exit does not mark a phone connected. A restart never leaves an impossible `active` child-process state.
- Pairing metadata is saved atomically to `data/pairing/sessions.json` with restricted permissions. No database is required. A real successful connection's credential files remain in the configured session directory.
- On startup, the service attempts one reconnect if a saved `SESSION_ID` (environment or project `.env`) or a previously connected session exists. Set `AUTO_RESUME=false` to disable that startup reconnect. No extra bot is started just to view the website.

## Persistent storage

Use a persistent volume for the data directory when the hosting platform supports one. For Heroku, set `CODE_BREAKER_DATA_DIR` to a mounted persistent path and/or use the bot's existing remote `SESSION_ID` authentication. Heroku's ephemeral filesystem does not preserve local files across dyno replacement. No Postgres add-on is required by this project. Set the remote session handle as a secret config variable; never commit `.env`.

The production bot can also save its remote handle to the project `.env`; the service reads that `SESSION_ID` on restart. Protect that file and never commit it. Successful local credential persistence survives an ordinary process restart in the same container/volume.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5000` | Pairing website HTTP port |
| `BOT_PORT` | `PORT + 1` | First port for the bot's own keep-alive server |
| `CODE_BREAKER_DATA_DIR` | `./data` | Credential and pairing metadata root |
| `JUNE_SESSION_DIR` | Generated auth path | Existing production auth-directory override |
| `SESSION_ID` | Empty / `.env` | Existing remote session handle |
| `PAIRING_START_TIMEOUT_MS` | `120000` | Startup wait before reporting no real code |
| `PAIRING_CODE_TTL_MS` | `300000` | Actual code expiry |
| `PAIRING_RATE_COOLDOWN_MS` | `600000` | Base WhatsApp rate-limit cooldown |
| `MAX_PAIRING_SESSIONS` | `1` | Maximum concurrently running bot processes |
| `AUTO_RESUME` | `true` | Reconnect saved credentials once on startup |
| `OWNER_NUMBER`, `PAIRING_NUMBER`, `OPENWEATHER_API_KEY` | Existing values | Preserved bot configuration |
| `JUNE_RSS_WARN_MB`, `JUNE_MAX_STORED_CHATS`, `JUNE_MAX_MEDIA_MB`, `JUNE_HOT_RELOAD` | Existing bot defaults | Preserved memory/runtime configuration |

Node.js 24 and npm 10 or newer are required. Install with `npm install` (or `npm ci` when the lockfile is present), then use `npm start` for the website plus bot. `npm run start:bot` runs only the bot. `npm test` runs the fake-bot API and persistence tests; test fixtures never run in production.

## Deployment

- **Heroku:** `Procfile` uses `web: node server.js`; Node buildpack, Heroku-26 and one web dyno are retained. No database add-on is declared.
- **Render:** `render.yaml` uses Node 24 and the same start command. Add a persistent disk if you want local credentials to survive redeployment.
- **Railway / Docker:** use `node server.js` or the Docker image. The image runs as the unprivileged `node` user; the workdir is owned by that user so auth directories and `.env` writes are permitted.

### Tests and live validation

Automated tests use deterministic fake bot processes to verify real code extraction, redacted logs, duplicate prevention, rate-limit cooldown, failure reporting, expiry, child termination, directory creation and restart metadata. They do not prove a WhatsApp connection.

**A real live WhatsApp pairing test has not been performed in this environment.** Do not treat a synthetic test code as proof of live pairing; follow the actual code on the website with a WhatsApp account, and verify the dashboard's connected state after login.
