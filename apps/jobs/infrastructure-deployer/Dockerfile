# Production Cloud Run Job — curriculum-infrastructure-deployer (Independent Image)
# Canonical runtime SA: infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com
# Canonical deployer SA: infra-deployer-deployer@curious-subject-477114-e4.iam.gserviceaccount.com (pipeline build SA: curriculum-ci-deployer)
# Artifact Registry image: europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-infrastructure-deployer
#
# Strict isolation & dependency audit:
#  - Contains ONLY the shared-platform infrastructure-deployer entrypoint and its verified CS-IIME execution dependencies.
#  - Runtime bundle external requires: `pg` and `dotenv/config` (pure JS, zero native addons / install scripts).
#  - Zero frontend bundles (dist/server-app, dist/flow-app), zero tests, zero secrets, zero payment-provisioning engines.

FROM node:22-slim AS builder
WORKDIR /app

ARG BUILD_COMMIT_SHA=unknown

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npx esbuild --version

COPY tsconfig.json ./
COPY packages ./packages
COPY src/data ./src/data
COPY server/authorization ./server/authorization
COPY server/capabilities ./server/capabilities
COPY server/cfipre ./server/cfipre
COPY server/csiime ./server/csiime
COPY server/db ./server/db
COPY server/domains/registrarAdapters.ts ./server/domains/registrarAdapters.ts
COPY server/piamVerificationAdapter.ts ./server/piamVerificationAdapter.ts
COPY server/schoolProvisioning.ts ./server/schoolProvisioning.ts
COPY server/sil ./server/sil
COPY apps/jobs/shared ./apps/jobs/shared
COPY apps/jobs/infrastructure-deployer ./apps/jobs/infrastructure-deployer

RUN npm run build:job:infrastructure-deployer

FROM node:22-slim AS runner
WORKDIR /app

ARG BUILD_COMMIT_SHA=unknown
LABEL org.opencontainers.image.title="curriculum-infrastructure-deployer" \
      org.opencontainers.image.description="Curriculum Server independent Shared-Platform Infrastructure Deployer Cloud Run Job" \
      org.opencontainers.image.revision="${BUILD_COMMIT_SHA}" \
      com.curriculumserver.workload="curriculum-infrastructure-deployer" \
      com.curriculumserver.runtime-sa="infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com"

ENV NODE_ENV=production \
    SPECIALIST_JOB_KIND=infrastructure-deployer \
    BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && node -e "require('pg'); require('dotenv');" \
    && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-infrastructure-deployer.cjs ./dist/jobs/curriculum-infrastructure-deployer.cjs
COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-infrastructure-deployer.cjs.map ./dist/jobs/curriculum-infrastructure-deployer.cjs.map

USER node

ENTRYPOINT ["node"]
CMD ["dist/jobs/curriculum-infrastructure-deployer.cjs"]
