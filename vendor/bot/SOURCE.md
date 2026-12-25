# Production command source

Snapshot of the production build (version 3.1.3), copied without changes to JavaScript files. The supervisor provisions a separate copy for every linked device. Node dependencies resolve to the repository root; per-instance cwd, auth, JUNE_DB_DIR, JUNE_DB_FILE, .env, temporary files and process are isolated. Internal compatibility identifiers are retained. No remote session handle or API key is included.
