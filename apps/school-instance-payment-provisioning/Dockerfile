# School Instance Payment Provisioning Service (`school-instance-payment-provisioning`)
# Dedicated Internal-Only Cloud Run Production Dockerfile
#
# Runtime Identity:  school-payment-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com
# Deployer Identity: school-payment-deployer@curious-subject-477114-e4.iam.gserviceaccount.com
#
# Builds and runs ONLY the standalone school-instance-payment-provisioning bundle
# (dist/school-payment-provisioning/server.cjs). Never bundles Unified Backend, SCME,
# Curriculum Billing Payments, central Payment Provider Provisioner, or frontend apps.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY apps/school-instance-payment-provisioning ./apps/school-instance-payment-provisioning
COPY packages ./packages
COPY server ./server
COPY src ./src

RUN npm run build:school-payment-provisioning \
  && test -f dist/school-payment-provisioning/server.cjs \
  && ! test -e dist/server.cjs \
  && ! test -e dist/server-app \
  && ! test -e dist/flow-app

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV SERVICE_NAME=school-instance-payment-provisioning
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist/school-payment-provisioning/server.cjs ./dist/school-payment-provisioning/server.cjs
COPY --from=builder --chown=node:node /app/dist/school-payment-provisioning/server.cjs.map ./dist/school-payment-provisioning/server.cjs.map

USER node

EXPOSE 8080

CMD ["node", "dist/school-payment-provisioning/server.cjs"]
