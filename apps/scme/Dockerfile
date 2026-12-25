# Central Secrets and Credentials Management Engine (curriculum-scme)
# Dedicated Internal-Only Cloud Run Production Dockerfile (Option A)
#
# Builds and runs ONLY the standalone curriculum-scme microservice (dist/scme/server.cjs)
# together with read-only SQL migration files required for schema/migration verification.
# Never builds, bundles, copies, or executes Unified Backend or any frontend application.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy ONLY standalone SCME entry point, server modules, shared types/services, and SQL migrations
COPY tsconfig.json ./
COPY apps/scme ./apps/scme
COPY packages ./packages
COPY server ./server
COPY src ./src

# Compile ONLY curriculum-scme to standalone CommonJS JavaScript (no frontend Vite or Unified Backend build)
RUN npm run build:scme \
  && test -f dist/scme/server.cjs \
  && ! test -e dist/server.cjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV SCME_ENVIRONMENT=PRODUCTION
ENV SCME_STANDALONE_MODE=true
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

# Install only production dependencies (no tsx, typescript, vite, or esbuild at runtime)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled SCME bundle and read-only SQL migrations (dedicated SCME chain + central reference)
COPY --from=builder --chown=node:node /app/dist/scme/server.cjs ./dist/scme/server.cjs
COPY --from=builder --chown=node:node /app/dist/scme/server.cjs.map ./dist/scme/server.cjs.map
COPY --from=builder --chown=node:node /app/src/db/scme-migrations ./src/db/scme-migrations
COPY --from=builder --chown=node:node /app/src/db/migrations ./src/db/migrations

USER node

EXPOSE 8080

CMD ["node", "dist/scme/server.cjs"]
