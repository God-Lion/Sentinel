# ==============================================================================
# Multi-Stage Dockerfile for Enterprise Agent Pipeline
# Stage 1: Build & Compile TypeScript
# Stage 2: Hardened Slim Production Runtime with Playwright & MCP support
# ==============================================================================

# --- Stage 1: Builder ---
FROM node:22-bookworm-slim AS builder

WORKDIR /build

# Enable Corepack for pnpm (pinned major version for reproducible builds)
ARG PNPM_VERSION=10
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# Copy dependency manifests
COPY package.json pnpm-lock.yaml ./

# Install all dependencies (including devDependencies for build)
RUN pnpm install --frozen-lockfile

# Copy application source code and configuration
COPY tsconfig.json vite.config.ts ./
COPY scripts/ ./scripts/
COPY bin/ ./bin/
COPY profiles/ ./profiles/
COPY src/ ./src/

# Compile TypeScript and copy assets to dist/
RUN pnpm run build

# Prune devDependencies to keep production bundle lean
RUN pnpm prune --prod

# --- Stage 2: Production Runner ---
FROM node:22-bookworm-slim AS runner

WORKDIR /app

# Install runtime system dependencies for Playwright headless Chromium and networking
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libdbus-1-3 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libpango-1.0-0 \
    libcairo2 \
    libasound2 \
    && rm -rf /var/lib/apt/lists/*

# Create persistent storage directories
RUN mkdir -p /app/db /app/workspace /app/logs /app/profiles && \
    chown -R node:node /app

# Enable Corepack for pnpm in runtime if needed
ARG PNPM_VERSION=10
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# Copy production node_modules from builder
COPY --from=builder --chown=node:node /build/node_modules ./node_modules
COPY --from=builder --chown=node:node /build/package.json ./package.json
COPY --from=builder --chown=node:node /build/dist ./dist
COPY --from=builder --chown=node:node /build/profiles ./profiles
COPY --from=builder --chown=node:node /build/scripts ./scripts
COPY --from=builder --chown=node:node /build/bin ./bin

# Environment configurations
ENV NODE_ENV=production
ENV SERVER_PORT=8787
ENV PORT=8787
ENV PIPELINE_WORKSPACE_DB=/app/db/workspaces
ENV PIPELINE_BOARD_DB=/app/db/board.db
ENV PIPELINE_SCHEDULE_DB=/app/db/schedules.db
ENV PIPELINE_PREFS_DB=/app/db/preferences.db
ENV PIPELINE_LESSONS_DB=/app/db/lessons.db
ENV PIPELINE_RUN_DB=/app/db/run_state.db
ENV PIPELINE_EVENTS_DB=/app/db/events.db
ENV PIPELINE_CONTEXT_DB=/app/db/context.db
ENV PIPELINE_LOG_DIR=/app/logs

# Switch to non-root node user for zero-trust container security
USER node

# Expose API and Studio port
EXPOSE 8787

# Liveness and readiness health probe
HEALTHCHECK --interval=20s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:8787/api/health', { headers: { 'x-pipeline-client': 'ui' } }).then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

# Default entrypoint: starts the standalone API server
CMD ["node", "dist/server/index.js"]
