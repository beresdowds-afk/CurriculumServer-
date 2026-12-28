# Specialist Cloud Run Job #3 — Domain Manager (Independent Image)
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY packages ./packages
COPY server/csiime ./server/csiime
COPY apps/jobs/domain-manager ./apps/jobs/domain-manager
RUN npx esbuild apps/jobs/domain-manager/index.ts --bundle --platform=node --format=cjs --packages=external --sourcemap --outfile=dist/jobs/domain-manager.cjs

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder --chown=node:node /app/dist/jobs/domain-manager.cjs ./dist/jobs/domain-manager.cjs
USER node
CMD ["node", "dist/jobs/domain-manager.cjs"]
