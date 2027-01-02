# Curriculum Server School Instance Billing & Payments Runtime (CSIBPR)
# Reusable, Versioned Production Container Image Blueprint
# STATUS: BUILD DEFINITION ONLY — NO IMAGE HAS BEEN BUILT OR PUSHED
#
# Architectural Rule:
#   ONE SCHOOL INSTANCE = ONE DEDICATED CLOUD RUN SERVICE (`csibpr-<school-slug>`).
#   Deploy this identical immutable image independently for each school instance
#   with its own dedicated service account, school identity env vars, and
#   school-scoped Secret Manager / SCME access.
#
# Builds ONLY `dist/csibpr/server.cjs` (`npm run build:csibpr`).
# Strictly separate from:
#   - apps/payment-provider-provisioner/Dockerfile (central provisioner)
#   - apps/billing-payments/Dockerfile (platform SaaS billing)

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY packages ./packages
COPY server ./server
COPY src/services/tenantSecurityContext.ts ./src/services/tenantSecurityContext.ts
COPY apps/school-instance-billing-payments-runtime ./apps/school-instance-billing-payments-runtime

RUN npm run build:csibpr \
  && test -f dist/csibpr/server.cjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV CSIBPR_AUTOSTART=true
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist/csibpr/server.cjs ./dist/csibpr/server.cjs
COPY --from=builder --chown=node:node /app/dist/csibpr/server.cjs.map ./dist/csibpr/server.cjs.map

USER node

EXPOSE 8080

CMD ["node", "dist/csibpr/server.cjs"]
