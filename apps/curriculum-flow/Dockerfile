# Curriculum Flow Frontend - Cloud Run Production Dockerfile
# Builds and serves ONLY Curriculum Flow (dist/flow-app).
# Never copies or serves Curriculum Server artifacts.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy only Curriculum Flow build inputs and required shared sources
COPY tsconfig.json vite.flow.config.ts ./
COPY public ./public
COPY packages ./packages
COPY src ./src
COPY server/security/frontendBackendProxy.ts ./server/security/frontendBackendProxy.ts
COPY apps/curriculum-flow ./apps/curriculum-flow

# Build standalone Curriculum Flow frontend bundle (dist/flow-app)
# and compile the Express runtime server to standalone CommonJS JavaScript
RUN npm run build:flow \
  && npm run build:flow:runtime \
  && test -f dist/flow-app/index.html \
  && grep -q 'data-app-identity="curriculum_flow"' dist/flow-app/index.html \
  && ! test -e dist/server-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV APP_IDENTITY=curriculum_flow
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

# Install only production dependencies (no tsx, typescript, vite, or esbuild)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy ONLY the compiled Curriculum Flow static output and compiled Node server
COPY --from=builder --chown=node:node /app/dist/flow-app ./dist/flow-app
COPY --from=builder --chown=node:node /app/dist/flow-runtime/index.cjs ./dist/flow-runtime/index.cjs

USER node

EXPOSE 8080

CMD ["node", "apps/curriculum-flow/server.mjs"]
