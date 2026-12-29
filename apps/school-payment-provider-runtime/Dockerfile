# School Payment Provider Runtime Job - Production Container Blueprint
# STATUS: BUILD DEFINITION ONLY — NO IMAGE HAS BEEN BUILT OR PUSHED
# Builds and runs ONLY the standalone Cloud Run Job entrypoint:
#   dist/school-payment-runtime.mjs (npm run build:school-payment-runtime)
#
# Distinct from:
#   - apps/payment-provider-provisioner/Dockerfile (central provisioner job)
#   - server/billingPaymentsServer.ts (platform billing service)
#
# Each school instance MUST deploy this immutable image under its own dedicated
# runtime service account (NEVER PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY and NEVER
# a shared cross-school service account).

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy backend TypeScript sources required for the runtime job bundle
COPY tsconfig.json ./
COPY packages ./packages
COPY server ./server

# Compile standalone ESM Cloud Run Job bundle
RUN npm run build:school-payment-runtime \
  && test -f dist/school-payment-runtime.mjs \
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
COPY --from=builder --chown=node:node /app/dist/school-payment-runtime.mjs ./dist/school-payment-runtime.mjs
COPY --from=builder --chown=node:node /app/dist/school-payment-runtime.mjs.map ./dist/school-payment-runtime.mjs.map

USER node

CMD ["node", "dist/school-payment-runtime.mjs"]
