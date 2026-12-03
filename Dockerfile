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
COPY . .
RUN pnpm install --frozen-lockfile --filter "@agentkit-mcp/node..." \
 && pnpm --filter @agentkit-mcp/node build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATABASE_PATH=/data/agentkit-mcp.db
WORKDIR /app
# The bundle is self-contained: no node_modules and no package manager. Files stay owned by root,
# so the runtime user can write only to /data.
COPY --from=build /src/apps/node/dist/ ./
COPY LICENSE ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "healthcheck.js"]
# node:sqlite still prints an ExperimentalWarning on Node 22; it is expected and not actionable.
CMD ["node", "--disable-warning=ExperimentalWarning", "main.js"]
