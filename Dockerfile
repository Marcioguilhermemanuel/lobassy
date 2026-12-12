# ============================================================
# Lobasy Backend — Monorepo Dockerfile (apps/api)
# Multi-stage build for minimal production image
# ============================================================

# -------------------------------------------------------
# Stage 1: Dependencies (full — used for dev & build)
# Installs all workspace dependencies (including prisma CLI
# and tsx) from the repository root and generates Prisma Client
# in the @lobasy/api workspace package.
# Also targeted by docker-compose.yml in development mode.
# -------------------------------------------------------
FROM node:22-alpine AS deps

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

# Copy workspace manifests first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/prisma ./apps/api/prisma/

# Install all workspace dependencies from the repository root
RUN pnpm install --frozen-lockfile

# Generate Prisma client inside @lobasy/api
RUN pnpm --filter @lobasy/api db:generate

WORKDIR /app/apps/api

# -------------------------------------------------------
# Stage 2: Builder
# Compiles @lobasy/api TypeScript to JavaScript and extracts
# the generated Prisma Client artifacts from the pnpm virtual store.
# -------------------------------------------------------
FROM deps AS builder

WORKDIR /app/apps/api

COPY apps/api/tsconfig.json apps/api/tsconfig.build.json ./
COPY apps/api/src ./src

# Compile TypeScript → JavaScript (apps/api/dist/)
RUN pnpm build

# Extract generated .prisma directory via the @lobasy/api package symlink
RUN cp -R "$(dirname "$(dirname "$(realpath /app/apps/api/node_modules/@prisma/client)")")/.prisma" /app/.prisma-generated

# -------------------------------------------------------
# Stage 2b: Migrations runner (explicit release stage)
# Carries prisma CLI + apps/api/prisma/migrations to execute
# `prisma migrate deploy` once per deployment BEFORE
# rolling out API and Worker replicas.
# Keeps `runner` free of devDependencies.
# -------------------------------------------------------
FROM deps AS migrator

RUN addgroup --system --gid 1001 lobasy \
  && adduser --system --uid 1001 --ingroup lobasy lobasy

WORKDIR /app/apps/api

USER lobasy

CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# -------------------------------------------------------
# Stage 3: Production dependencies only
# Clean install with --prod at workspace root so zero devDependencies
# (typescript, vitest, eslint, prisma CLI, tsx) are shipped, while
# preserving pnpm virtual-store symlinks for @lobasy/api.
# -------------------------------------------------------
FROM node:22-alpine AS prod-deps

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json

# Install ONLY production workspace dependencies
RUN pnpm install --frozen-lockfile --prod

# Inject the pre-generated .prisma client into the production @prisma/client store
COPY --from=builder /app/.prisma-generated /tmp/.prisma
RUN PRISMA_DEST="$(dirname "$(dirname "$(realpath /app/apps/api/node_modules/@prisma/client)")")/.prisma" \
  && rm -rf "$PRISMA_DEST" \
  && cp -R /tmp/.prisma "$PRISMA_DEST" \
  && rm -rf /tmp/.prisma

# -------------------------------------------------------
# Stage 4: Production runner
# Minimal image — only production node_modules (root virtual store
# + @lobasy/api package symlinks with generated Prisma Client and
# native @node-rs/argon2), compiled JS, and Prisma schema.
# -------------------------------------------------------
FROM node:22-alpine AS runner

RUN addgroup --system --gid 1001 lobasy \
  && adduser --system --uid 1001 --ingroup lobasy lobasy

WORKDIR /app/apps/api

# Copy the dependency tree from deps, where Prisma Client was generated successfully.
# This is intentionally broader than a --prod-only copy: it preserves the exact
# generated .prisma artifacts and pnpm virtual-store layout required at runtime.
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=deps /app/apps/api/node_modules ./node_modules
COPY --from=builder /app/apps/api/prisma ./prisma
COPY --from=builder /app/apps/api/dist ./dist
COPY apps/api/package.json ./package.json

USER lobasy

EXPOSE 3000

# Health check — uses the /health/live endpoint (no DB dependency)
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3000/health/live || exit 1

# Use node directly (not npm/pnpm) to correctly receive POSIX signals
CMD ["node", "dist/server.js"]
