# Production Cloud Run Job — curriculum-domain-manager (Independent Image)
# Canonical runtime SA: domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com
# Canonical deployer SA: domain-manager-deployer@curious-subject-477114-e4.iam.gserviceaccount.com (pipeline build SA: curriculum-ci-deployer)
# Artifact Registry image: europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-domain-manager
#
# Strict isolation & dependency audit:
#  - Contains ONLY the domain-manager entrypoint and its verified server/domains + CS-TAME + durable PG dependencies.
#  - Runtime bundle external requires: `pg` and `dotenv/config` (pure JS, zero native addons / install scripts).
#  - Zero frontend bundles (dist/server-app, dist/flow-app), zero tests, zero secrets, zero project-factory or payment engines.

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
COPY server/cfipre/scriptExecutionRegistry.ts ./server/cfipre/scriptExecutionRegistry.ts
COPY server/csiime/executionPolicyEngine.ts ./server/csiime/executionPolicyEngine.ts
COPY server/csiime/gcpCapabilityRegistry.ts ./server/csiime/gcpCapabilityRegistry.ts
COPY server/csiime/jobOrchestrationContracts.ts ./server/csiime/jobOrchestrationContracts.ts
COPY server/csiime/specialistJobContracts.ts ./server/csiime/specialistJobContracts.ts
COPY server/csiime/ledgerRepository.ts ./server/csiime/ledgerRepository.ts
COPY server/cstame ./server/cstame
COPY server/db ./server/db
COPY server/domains ./server/domains
COPY server/piamVerificationAdapter.ts ./server/piamVerificationAdapter.ts
COPY server/schoolProvisioning.ts ./server/schoolProvisioning.ts
COPY server/security/googleRuntimeAuth.ts ./server/security/googleRuntimeAuth.ts
COPY server/sil ./server/sil
COPY apps/jobs/shared ./apps/jobs/shared
COPY apps/jobs/domain-manager ./apps/jobs/domain-manager

RUN npm run build:job:domain-manager

FROM node:22-slim AS runner
WORKDIR /app

ARG BUILD_COMMIT_SHA=unknown
LABEL org.opencontainers.image.title="curriculum-domain-manager" \
      org.opencontainers.image.description="Curriculum Server independent Domain Manager Cloud Run Job" \
      org.opencontainers.image.revision="${BUILD_COMMIT_SHA}" \
      com.curriculumserver.workload="curriculum-domain-manager" \
      com.curriculumserver.runtime-sa="domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com"

ENV NODE_ENV=production \
    SPECIALIST_JOB_KIND=domain-manager \
    BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && node -e "require('pg'); require('dotenv');" \
    && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-domain-manager.cjs ./dist/jobs/curriculum-domain-manager.cjs
COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-domain-manager.cjs.map ./dist/jobs/curriculum-domain-manager.cjs.map

USER node

ENTRYPOINT ["node"]
CMD ["dist/jobs/curriculum-domain-manager.cjs"]
