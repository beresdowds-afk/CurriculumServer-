# Unified Backend API & Control Plane - Cloud Run Production Dockerfile
# Builds and runs ONLY the standalone unified-backend Node.js server (dist/server.cjs)
# together with read-only SQL migration files required for migration readiness checks.
# Never builds, copies, or serves Curriculum Server or Curriculum Flow frontend bundles.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy backend TypeScript entry point, server modules, shared types/services, and SQL migrations
COPY tsconfig.json server.ts ./
COPY packages ./packages
COPY server ./server
COPY src ./src

# Compile unified-backend to standalone CommonJS JavaScript (no frontend Vite build)
RUN npm run build:backend \
  && test -f dist/server.cjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV UNIFIED_BACKEND_API_ONLY=true
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}
ENV GOOGLE_CLOUD_PROJECT=curious-subject-477114-e4
ENV GOOGLE_CLOUD_LOCATION=europe-west1
ENV GOOGLE_GENAI_USE_VERTEXAI=true
ENV AI_IMPERSONATED_SERVICE_ACCOUNT=ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com

# Install only production dependencies (no tsx, typescript, or esbuild at runtime)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled backend bundle and read-only SQL migrations for readiness/checksum checks
COPY --from=builder --chown=node:node /app/dist/server.cjs ./dist/server.cjs
COPY --from=builder --chown=node:node /app/dist/server.cjs.map ./dist/server.cjs.map
COPY --from=builder --chown=node:node /app/src/db/migrations ./src/db/migrations

# Provide writable runtime data directory owned by non-root node user
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

EXPOSE 8080

CMD ["node", "dist/server.cjs"]
