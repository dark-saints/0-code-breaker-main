# 𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ

A WhatsApp MD-style multi-command bot built on Baileys, with an automatic mobile pairing website and genuinely independent bot-device processes.

## Deploy with one click

[![Deploy to Heroku](https://www.herokucdn.com/deploy/button.svg)](https://www.heroku.com/deploy?template=https://github.com/dark-saints/0-code-breaker-main)

Click the button, choose an app name and region, then submit the Heroku form. The manifest provisions one Basic web dyno and Heroku Postgres Essential-0 for durable encrypted instance storage. After Heroku finishes, press **View**. The pairing website opens automatically at `/`; ordinary users do not need a terminal or manual process commands.

The Heroku Basic dyno and Postgres plan are paid Heroku services. The application deliberately does not claim that either the dyno or the database is free. One web dyno is used because Eco/Basic process-type limits do not provide shared storage between multiple dynos. The supervisor runs up to three independent bot subprocesses inside that dyno by default; memory use and WhatsApp's own linked-device limits still apply.

## Pair a device

On the website, enter a full international WhatsApp number without `+` or a leading zero and tap **Generate pairing code**. The bot process requests the real code from WhatsApp. In WhatsApp open **Settings → Linked devices → Link with phone number instead**, enter the displayed code, and use **Copy code** if needed. The code expires after five minutes.

After linking, the device registration requests the display name **𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ**. WhatsApp may normalize the label on some clients; the pairing request itself continues to use a recognized Chrome/macOS identity.

The page has **Link another device** for a new independent instance. A second request for the same phone is not attached to an existing session. Each instance has its own UUID, authentication directory, runtime working directory, database path, process, port, lifecycle, rate-limit cooldown, and durable credential snapshot. A failure, stop, restart, or reconnect of one instance does not stop the others. A request ID makes a network retry idempotent without accidentally creating a duplicate instance.

The website displays only a code emitted by the bot process. It never fabricates pairing codes or bypasses WhatsApp restrictions. WhatsApp may rate-limit a phone across several new linked devices even though the application keeps each instance isolated; a cooldown on one instance does not automatically stop the others.

## Storage and reconnect behavior (no database)

The default Heroku deployment does not attach Postgres and does not require a database URL. Each instance's credentials and metadata are encrypted in the app's local `data/` directory. Heroku dyno storage is temporary: if Heroku replaces the dyno or its local data is lost, saved sessions are lost and each device must be linked again. `AUTO_RESUME=false` prevents old devices from automatically reconnecting after a service restart. This matches a relink-on-restart workflow; it is not durable backup storage.

If a deployment later chooses to provide `DATABASE_URL` and `CREDENTIAL_ENCRYPTION_KEY`, the optional Postgres-backed encrypted store remains available. Do not commit `.env`, session files, database exports, pairing codes, or any secret.

## Preserved bot functionality

The existing command source, plugins, Baileys dependency, configuration aliases and startup compatibility identifiers are preserved. The production command source is vendored under `vendor/bot` so deployment does not depend on a private remote download during startup. The supervisor uses **CODE_BREAKER** names in deployment configuration and maps them to legacy internal settings only when launching the bundled command implementation. Website, dashboard, deployment metadata and user-facing project identity use **𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ**.

The filesystem preflight creates nested credential directories before synchronous, callback and promise writes. It also notifies the supervisor after successful instance-scoped auth changes. On connection, process exit, and shutdown, the supervisor saves that instance's own encrypted snapshot. On restart, each saved instance restores its own snapshot before its own process is launched.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5000` | Pairing website port |
| `BOT_PORT` | `PORT + 1` | First per-instance bot port |
| `DATABASE_URL` | unset | Optional Postgres-backed encrypted store |
| `CREDENTIAL_ENCRYPTION_KEY` | local key file | Optional AES-256-GCM key material |
| `CODE_BREAKER_DATA_DIR` | `./data` | Local metadata and temporary instance root |
| `MAX_INSTANCES` | `3` | Maximum retained independent devices |
| `AUTO_RESUME` | `false` | Do not automatically reconnect saved devices after restart |
| `REQUIRE_PERSISTENT_STORAGE` | `false` | Use encrypted local storage; set `true` only when durable storage is configured |
| `PAIRING_START_TIMEOUT_MS` | `120000` | Time before reporting no real code |
| `PAIRING_CODE_TTL_MS` | `300000` | Real WhatsApp code lifetime |
| `PAIRING_RATE_COOLDOWN_MS` | `600000` | Base cooldown after rate-overlimit |
| `OWNER_NUMBER`, `OPENWEATHER_API_KEY` | existing values | Preserved bot configuration |
| `CODE_BREAKER_RSS_WARN_MB`, `CODE_BREAKER_MAX_STORED_CHATS`, `CODE_BREAKER_MAX_MEDIA_MB`, `CODE_BREAKER_HOT_RELOAD` | `350`, `150`, `48`, `false` | Production runtime tuning |

Node.js 24 and npm 10 or newer are required. Use `npm ci` and `npm start` for the website and supervisor, or `npm run start:bot` only when intentionally running the preserved bot entrypoint. `npm test` runs the deterministic test fixtures; those fixtures never run in production.

## Deployment alternatives

Heroku is the deployment manifest for the one-click View flow. Render, Railway and Docker can run `node server.js`. Without a database or persistent disk, a replaced container requires devices to be linked again.

## Tests and live validation

The automated suite has 21 passing tests. It covers syntax, configuration and API behavior; same-phone independent instances; distinct processes, ports, auth paths and runtime state; per-instance rate limits; idempotent retries; ENOENT prevention; encrypted snapshot storage; restart metadata; path traversal protection; failure reporting; expiry; deletion; and redacted diagnostics.

A real live WhatsApp pairing and a real Heroku deployment have **not** been performed in this environment. The automated pairing codes are deterministic fixture output and are not WhatsApp codes. Follow the actual code returned by a deployed bot with a WhatsApp account before treating a live connection as verified.
