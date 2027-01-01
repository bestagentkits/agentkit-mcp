# syntax=docker/dockerfile:1
# Self-hosted AgentKit MCP gateway: the Node adapter (apps/node) bundled into one file and run as a
# non-root user. Gateway state lives in a SQLite file on the /data volume.

# node:22.23.5-alpine3.24, pinned by digest. Bump the tag and digest together.
ARG NODE_IMAGE=node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# pnpm comes from the packageManager field of package.json through corepack.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
# Manifests and the lockfile first, so the dependency layer is rebuilt only when they change. Every
# workspace manifest is copied because the frozen lockfile describes the whole workspace.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches patches/
COPY packages/core/package.json packages/core/
COPY packages/console/package.json packages/console/
COPY packages/swarm/package.json packages/swarm/
COPY apps/node/package.json apps/node/
COPY apps/worker/package.json apps/worker/
COPY apps/swarm-runtime/package.json apps/swarm-runtime/
COPY apps/swarm-github/package.json apps/swarm-github/
COPY apps/swarm-sandbox/package.json apps/swarm-sandbox/
COPY apps/swarm-preview/package.json apps/swarm-preview/
COPY apps/fixture-upstream/package.json apps/fixture-upstream/
COPY test/conformance/package.json test/conformance/
COPY test/swarm-benchmark/package.json test/swarm-benchmark/
RUN pnpm install --frozen-lockfile --filter "@agentkit-mcp/node..."
COPY . .
RUN pnpm --filter @agentkit-mcp/node build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    AGENTKIT_MCP_HOST=0.0.0.0 \
    PORT=8787 \
    DATABASE_PATH=/data/agentkit-mcp.db
WORKDIR /app
# Alpine's security updates since the base image was made, and none of npm, corepack and yarn, which nothing
# here runs. Docker caches this step: build with --no-cache to take newer updates.
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
  /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
# The bundle is self-contained: no node_modules and no package manager. Only the JavaScript ships;
# the build's sourcemaps stay out of the image. Files stay owned by root, so the runtime user can
# write only to /data, which is owner-only because it holds sealed credentials and audit.
COPY --from=build /src/apps/node/dist/*.js ./
COPY LICENSE ./
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "healthcheck.js"]
# node:sqlite still prints an ExperimentalWarning on Node 22; it is expected and not actionable.
CMD ["node", "--disable-warning=ExperimentalWarning", "main.js"]
