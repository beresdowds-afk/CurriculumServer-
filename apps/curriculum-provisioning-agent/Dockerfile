# Curriculum Infrastructure Provisioning Agent
# Standalone fail-closed control-plane service.

FROM node:22-alpine AS builder

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY apps/curriculum-provisioning-agent ./apps/curriculum-provisioning-agent

RUN npm run build:cipa \
  && test -f dist/cipa/server.cjs

FROM node:22-alpine AS runner

ARG BUILD_COMMIT_SHA=unknown

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV BUILD_COMMIT_SHA=${BUILD_COMMIT_SHA}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && npm cache clean --force

COPY --from=builder --chown=node:node \
  /app/dist/cipa/server.cjs ./dist/cipa/server.cjs

USER node

EXPOSE 8080

CMD ["node", "dist/cipa/server.cjs"]
