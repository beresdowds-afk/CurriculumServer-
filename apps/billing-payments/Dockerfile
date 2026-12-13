# Dedicated Internal Billing & Payments Service - Cloud Run Production Dockerfile
# Builds and runs ONLY the standalone billing-payments server (dist/billing-payments.cjs).
# Deployed via deploy/deploy-billing-payments.sh with ingress=internal and no-allow-unauthenticated.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

# Reproducible dependency installation from lockfile
COPY package.json package-lock.json ./
RUN npm ci

# Copy backend TypeScript sources required for billing-payments bundle
COPY tsconfig.json ./
COPY packages ./packages
COPY server ./server
COPY src ./src

# Compile standalone CommonJS billing-payments bundle
RUN npm run build:billing-payments \
  && test -f dist/billing-payments.cjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV BILLING_PAYMENTS_AUTOSTART=true
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

# Install only production dependencies (no tsx, typescript, vite, or esbuild at runtime)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled billing-payments bundle owned by non-root node user
COPY --from=builder --chown=node:node /app/dist/billing-payments.cjs ./dist/billing-payments.cjs
COPY --from=builder --chown=node:node /app/dist/billing-payments.cjs.map ./dist/billing-payments.cjs.map

USER node

EXPOSE 8080

CMD ["node", "dist/billing-payments.cjs"]
