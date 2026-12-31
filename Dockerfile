# syntax=docker/dockerfile:1.29

FROM node@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS alpine-patched
# Keep the pinned base digest while applying Alpine's patched runtime libraries.
# Fail closed if a fix is unavailable; keep build/runtime aligned.
# The same constraints are satisfied by the older pinned build, so also take the newest BusyBox the
# architecture's repository offers. The aarch64 index can lag x86_64, so a fixed minimum would break arm64.
RUN apk add --no-cache \
    'busybox-binsh>=1.37.0-r32' \
    'busybox>=1.37.0-r32' \
    'libcrypto3>=3.5.9-r1' \
    'libssl3>=3.5.9-r1' \
    'musl-utils>=1.2.6-r3' \
    'musl>=1.2.6-r3' \
    'ssl_client>=1.37.0-r32' \
    'zlib>=1.3.2-r1' \
    && apk upgrade --no-cache busybox busybox-binsh ssl_client

FROM alpine-patched AS build
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN npm install --global --ignore-scripts pnpm@11.29.1 && pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.json typedoc.json ./
COPY src ./src
RUN pnpm run build

FROM alpine-patched AS runtime
WORKDIR /app

ARG VCS_REF=unknown
ARG BUILD_DATE=unknown
LABEL org.opencontainers.image.title="ssh-mcp-pro" \
      org.opencontainers.image.description="Secure MCP SSH automation server" \
      org.opencontainers.image.url="https://github.com/oaslananka/ssh-mcp-pro" \
      org.opencontainers.image.documentation="https://github.com/oaslananka/ssh-mcp-pro/blob/main/docs/docker.md" \
      org.opencontainers.image.source="https://github.com/oaslananka/ssh-mcp-pro" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

ENV NODE_ENV=production

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN npm install --global --ignore-scripts pnpm@11.29.1 && \
    pnpm install --prod --frozen-lockfile --ignore-scripts && \
    pnpm store prune && \
    rm -rf /root/.cache /root/.local/share/pnpm && \
    rm -rf /usr/local/lib/node_modules/npm && \
    rm -rf /usr/local/lib/node_modules/pnpm && \
    rm -rf /usr/local/lib/node_modules/corepack && \
    rm -rf /opt/yarn-v* && \
    rm -f /usr/local/bin/corepack /usr/local/bin/npm /usr/local/bin/npx && \
    rm -f /usr/local/bin/pnpm /usr/local/bin/pnpx && \
    rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=build /app/dist ./dist
COPY README.md LICENSE SECURITY.md SECURITY_DECISIONS.md ARCHITECTURE.md REGISTRY_SUBMISSION.md ./
COPY LICENSES ./LICENSES
COPY docs ./docs
COPY assets ./assets
COPY scripts/install-agent.sh scripts/install-agent.ps1 ./scripts/
COPY mcp.json server.json ./
COPY registry ./registry

RUN mkdir -p /app/data && chown -R node:node /app && chmod 0700 /app/data
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node dist/index.js --version >/dev/null || exit 1

ENTRYPOINT ["node", "dist/index.js"]
CMD []
