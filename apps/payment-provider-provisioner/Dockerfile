# Payment Provider Provisioner - Cloud Run Job Production Dockerfile
# Builds and runs ONLY the standalone Cloud Run Job entrypoint (dist/payment-provisioner.mjs)
# (Legacy Phase 4 deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml retired).

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy backend TypeScript sources required for payment-provider-provisioner bundle
COPY tsconfig.json ./
COPY packages ./packages
COPY server ./server

# Compile standalone ESM Cloud Run Job bundle
RUN npm run build:payment-provisioner \
  && test -f dist/payment-provisioner.mjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

# Install only production dependencies (no tsx, typescript, vite, or esbuild at runtime)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled job bundle owned by non-root node user
COPY --from=builder --chown=node:node /app/dist/payment-provisioner.mjs ./dist/payment-provisioner.mjs
COPY --from=builder --chown=node:node /app/dist/payment-provisioner.mjs.map ./dist/payment-provisioner.mjs.map

USER node

CMD ["node", "dist/payment-provisioner.mjs"]
