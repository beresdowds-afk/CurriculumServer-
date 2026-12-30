# Production Cloud Run Job — curriculum-project-factory (Independent Image)
# Canonical runtime SA: project-factory@curious-subject-477114-e4.iam.gserviceaccount.com
# Canonical deployer SA: project-factory-deployer@curious-subject-477114-e4.iam.gserviceaccount.com (pipeline build SA: curriculum-ci-deployer)
# Artifact Registry image: europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-project-factory
#
# Strict isolation & dependency audit:
#  - Contains ONLY the project-factory entrypoint and its verified CS-IIME 20-step project provisioning dependencies.
#  - Runtime bundle external requires: `pg` and `dotenv/config` (pure JS, zero native addons / install scripts).
#  - Zero frontend bundles (dist/server-app, dist/flow-app), zero tests, zero secrets, zero domain-manager or payment engines.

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
COPY server/csiime ./server/csiime
COPY server/db ./server/db
COPY server/piamVerificationAdapter.ts ./server/piamVerificationAdapter.ts
COPY server/schoolProvisioning.ts ./server/schoolProvisioning.ts
COPY server/security/googleRuntimeAuth.ts ./server/security/googleRuntimeAuth.ts
COPY server/sil ./server/sil
COPY apps/jobs/shared ./apps/jobs/shared
COPY apps/jobs/project-factory ./apps/jobs/project-factory

RUN npm run build:job:project-factory

FROM node:22-slim AS runner
WORKDIR /app

ARG BUILD_COMMIT_SHA=unknown
LABEL org.opencontainers.image.title="curriculum-project-factory" \
      org.opencontainers.image.description="Curriculum Server independent Project Factory Cloud Run Job" \
      org.opencontainers.image.revision="${BUILD_COMMIT_SHA}" \
      com.curriculumserver.workload="curriculum-project-factory" \
      com.curriculumserver.runtime-sa="project-factory@curious-subject-477114-e4.iam.gserviceaccount.com"

ENV NODE_ENV=production \
    SPECIALIST_JOB_KIND=project-factory \
    BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && node -e "require('pg'); require('dotenv');" \
    && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-project-factory.cjs ./dist/jobs/curriculum-project-factory.cjs
COPY --from=builder --chown=node:node /app/dist/jobs/curriculum-project-factory.cjs.map ./dist/jobs/curriculum-project-factory.cjs.map

USER node

ENTRYPOINT ["node"]
CMD ["dist/jobs/curriculum-project-factory.cjs"]
