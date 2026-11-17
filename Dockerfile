# ============================================================
# Lobasy Backend — Dockerfile
# Multi-stage build for minimal production image
# ============================================================

# -------------------------------------------------------
# Stage 1: Dependencies (full — used for dev & build)
# Installs all dependencies (including prisma CLI and tsx)
# and generates the Prisma Client.
# Also targeted by docker-compose.yml in development mode.
# -------------------------------------------------------
FROM node:22-alpine AS deps

# Install pnpm
RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

# Copy package manifests first for layer caching
# pnpm-workspace.yaml is required by pnpm 11.x for allowBuilds configuration
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY prisma ./prisma/

# Install all dependencies so prisma CLI (for db:generate) and tsx (for dev) are available
RUN pnpm install --frozen-lockfile

# Generate Prisma client (required at runtime and during TypeScript compilation)
RUN pnpm db:generate

# -------------------------------------------------------
# Stage 2: Builder
# Compiles TypeScript to JavaScript and extracts the
# generated Prisma Client artifacts.
# -------------------------------------------------------
FROM deps AS builder

WORKDIR /app

# Copy source and build config
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src

# Compile TypeScript → JavaScript (dist/)
RUN pnpm build

# Extract generated .prisma directory from the pnpm virtual store
RUN cp -R "$(dirname "$(dirname "$(realpath node_modules/@prisma/client)")")/.prisma" /app/.prisma-generated

# -------------------------------------------------------
# Stage 2b: Migrations runner (explicit release stage)
# Carries prisma CLI + prisma/migrations to execute
# `prisma migrate deploy` once per deployment BEFORE
# rolling out API and Worker replicas.
# Keeps `runner` free of devDependencies.
# -------------------------------------------------------
FROM deps AS migrator

RUN addgroup --system --gid 1001 lobasy \
  && adduser --system --uid 1001 --ingroup lobasy lobasy

WORKDIR /app

USER lobasy

CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# -------------------------------------------------------
# Stage 3: Production dependencies only
# Clean install with --prod so zero devDependencies
# (typescript, vitest, eslint, prisma CLI, tsx) are shipped.
# -------------------------------------------------------
FROM node:22-alpine AS prod-deps

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install ONLY production dependencies
RUN pnpm install --frozen-lockfile --prod

# Inject the pre-generated .prisma client into the production @prisma/client store
COPY --from=builder /app/.prisma-generated /tmp/.prisma
RUN cp -R /tmp/.prisma "$(dirname "$(dirname "$(realpath node_modules/@prisma/client)")")/.prisma" \
  && rm -rf /tmp/.prisma

# -------------------------------------------------------
# Stage 4: Production runner
# Minimal image — only production node_modules (with
# generated Prisma Client and native @node-rs/argon2),
# compiled JS and Prisma schema. No source, no devDeps.
# -------------------------------------------------------
FROM node:22-alpine AS runner

# Create non-root user for security
RUN addgroup --system --gid 1001 lobasy \
  && adduser --system --uid 1001 --ingroup lobasy lobasy

WORKDIR /app

# Copy ONLY production artefacts from the appropriate stages:
#   - node_modules (prod-only + generated Prisma client) from prod-deps
#   - prisma schema + migrations from builder
#   - compiled JS from builder
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/dist ./dist
COPY package.json ./

# Switch to non-root user
USER lobasy

EXPOSE 3000

# Health check — uses the /health/live endpoint (no DB dependency)
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3000/health/live || exit 1

# Use node directly (not npm/pnpm) to correctly receive POSIX signals
CMD ["node", "dist/server.js"]
