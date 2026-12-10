# Curriculum Server Frontend - Cloud Run Production Dockerfile
# Builds and serves ONLY Curriculum Server (dist/server-app).
# Never copies or serves Curriculum Flow artifacts.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy only Curriculum Server build inputs and required shared sources
COPY tsconfig.json vite.server.config.ts ./
COPY public ./public
COPY packages ./packages
COPY src ./src
COPY server/security/frontendBackendProxy.ts ./server/security/frontendBackendProxy.ts
COPY apps/curriculum-server ./apps/curriculum-server

# Build standalone Curriculum Server frontend bundle (dist/server-app)
# and compile the Express runtime server to standalone CommonJS JavaScript
RUN npm run build:server \
  && npm run build:server:runtime \
  && test -f dist/server-app/index.html \
  && grep -q 'data-app-identity="curriculum_server"' dist/server-app/index.html \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV APP_IDENTITY=curriculum_server
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

# Install only production dependencies (no tsx, typescript, vite, or esbuild)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy ONLY the compiled Curriculum Server static output and compiled Node server
COPY --from=builder --chown=node:node /app/dist/server-app ./dist/server-app
COPY --from=builder --chown=node:node /app/dist/server-runtime/index.cjs ./dist/server-runtime/index.cjs

USER node

EXPOSE 8080

CMD ["node", "dist/server-runtime/index.cjs"]
