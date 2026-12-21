# syntax=docker/dockerfile:1
#
# 𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ (loader distribution) — container image.
# Node 24 matches the package engine requirement.
# Retest native dependencies when changing the Node major.
#
# NOTE: this image ships only the LOADER. At startup it downloads the real
# bot source (REPO_URL, overridable via env) into node_modules/xsqlite3/
# and runs it from there; the bot's require() calls resolve against this
# image's node_modules.

FROM node:24-bookworm-slim

# Compiler toolchain as a fallback for better-sqlite3 when its prebuilt
# binary cannot be downloaded. ffmpeg itself comes from ffmpeg-static (npm).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies in their own layer so source edits don't reinstall everything.
# No lockfile by design (this distribution resolves at build time).
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi

# Loader source (see .dockerignore for what is excluded).
COPY . .

# The loader writes to /app at runtime (.env, .update-backup, data/) and creates
# node_modules/xsqlite3/core0..core4/lib_signals/ for the downloaded bot,
# so the entire workdir — node_modules included — must be owned by the
# runtime user. Never run as root.
RUN chown -R node:node /app
USER node

# server.js serves the pairing website on $PORT; the bot it launches gets
# PORT+1 for its own keep-alive status server. EXPOSE documents
# the default for platforms that auto-detect.
EXPOSE 5000

CMD ["node", "server.js"]

