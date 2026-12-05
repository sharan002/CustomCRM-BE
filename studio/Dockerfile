# AI Studio runner image. The worker (worker.mjs, on the host) starts one short-lived container from this image per
# step of a request:
#   • agent step:  node /opt/studio/agent/run-agent.mjs   — only that workspace's src/ (rw) and runtime/ (ro) mounted
#   • build step:  node /opt/studio/runner/build.mjs       — src/ read-only, an output folder, and NO network
# The image holds code only; no keys. Build it on the EC2 host:  docker build -t crm-studio-runner:latest .
FROM node:22-bookworm-slim

WORKDIR /opt/studio

# Page build project (React, Vite, Tailwind). Dev dependencies are needed: this is the build toolchain.
COPY runner/package.json runner/package-lock.json ./runner/
RUN cd runner && npm ci --include=dev --no-audit --no-fund && npm cache clean --force

# Claude Agent SDK (bundles the Claude Code runtime for this platform)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY runner/index.html runner/build.mjs ./runner/
COPY runner/runtime ./runner/runtime
COPY agent ./agent
COPY lib ./lib

ENV NODE_ENV=production
# Containers are started with --user <worker uid>, --read-only and a tmpfs on /tmp (HOME=/tmp/home).
USER node
