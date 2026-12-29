# syntax=docker/dockerfile:1
#
# Production image for the persistent world server.
#
# Stages:
#   base       Node 22 slim + pnpm 11 (build tool only)
#   builder    install all deps (incl. dev) and compile TypeScript to dist/
#   prod-deps  install runtime dependencies only (ws, zod)
#   runtime    Node 22 slim, non-root `node` user, compiled JS + prod deps only
#
# The runtime entrypoint is compiled JS (`node dist/src/main.js`); production
# does not need tsx, TypeScript sources, tests or the pnpm toolchain. Node 22
# ships `node:sqlite`, so the optional sqlite store works without extra packages.
#
# Image metadata can be supplied by CI (all optional):
#   VERSION   image version string (default "dev")
#   REVISION  source revision / git sha (default "unknown")
#   OCI_SOURCE source repository URL for OCI labels (default empty)

ARG NODE_VERSION=22
ARG PNPM_VERSION=11.22.0

FROM node:${NODE_VERSION}-slim AS base
ARG PNPM_VERSION
WORKDIR /app
RUN npm install -g pnpm@${PNPM_VERSION} \
    && pnpm --version

FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY games ./games
COPY scripts ./scripts
COPY sdk ./sdk
COPY agents ./agents
COPY tests ./tests

RUN pnpm build \
    && test -f dist/src/main.js \
    && test -f dist/scripts/restore-backup.js

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --prod --frozen-lockfile \
    && node -e "for (const m of ['ws', 'zod']) require.resolve(m)" \
    && test ! -d node_modules/typescript

FROM node:${NODE_VERSION}-slim AS runtime
ARG NODE_VERSION
ARG VERSION=dev
ARG REVISION=unknown
ARG OCI_SOURCE=""

# OCI image metadata. CI/release builds also pass docker/metadata-action labels.
LABEL org.opencontainers.image.title="persistent-world-server" \
      org.opencontainers.image.description="Headless persistent multi-participant game world server" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.base.name="docker.io/library/node:${NODE_VERSION}-slim"

# Production defaults. OPS_HOST=0.0.0.0 makes the ops port reachable through a
# Docker port mapping and the in-container healthcheck; publish it to host
# loopback only (see docker-compose.yml / docker-compose.prod.yml /
# docs/deployment.md). Admin ops endpoints stay disabled until ADMIN_TOKEN is
# set.
ENV NODE_ENV=production \
    WORLD_DATA_DIR=/data \
    PORT=3000 \
    OPS_PORT=3001 \
    OPS_HOST=0.0.0.0

WORKDIR /app

# Owned by the unprivileged `node` user (uid 1000), including a fresh named
# volume mounted at /data. The root filesystem can be mounted read-only at
# runtime as long as /data is writable and /tmp is a tmpfs.
RUN mkdir -p /data && chown node:node /data \
    && node -e "require('node:sqlite')"

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --from=builder --chown=node:node /app/dist/src ./dist/src
COPY --from=builder --chown=node:node /app/dist/games ./dist/games
COPY --from=builder --chown=node:node /app/dist/scripts/restore-backup.js ./dist/scripts/restore-backup.js

USER node

EXPOSE 3000 3001
VOLUME ["/data"]
STOPSIGNAL SIGTERM

# Probe public /health on the ops port. Reads OPS_PORT at runtime so overriding
# it still works; when ops is disabled (-1) or ephemeral (0), fall back to a
# TCP connect check on the WebSocket PORT instead.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "const net=require('node:net');const ops=process.env.OPS_PORT??'3001';if(ops!=='-1'&&ops!=='0'){fetch('http://127.0.0.1:'+ops+'/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1));}else{const s=net.connect(Number(process.env.PORT||'3000'),'127.0.0.1',()=>{s.end();process.exit(0);});s.on('error',()=>process.exit(1));s.setTimeout(2500,()=>{s.destroy();process.exit(1);});}"

CMD ["node", "dist/src/main.js"]
