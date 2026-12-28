# Specialist Cloud Run Job #2 — Infrastructure Deployer (Independent Image)
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY packages ./packages
COPY server/csiime ./server/csiime
COPY apps/jobs/infrastructure-deployer ./apps/jobs/infrastructure-deployer
RUN npx esbuild apps/jobs/infrastructure-deployer/index.ts --bundle --platform=node --format=cjs --packages=external --sourcemap --outfile=dist/jobs/infrastructure-deployer.cjs

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder --chown=node:node /app/dist/jobs/infrastructure-deployer.cjs ./dist/jobs/infrastructure-deployer.cjs
USER node
CMD ["node", "dist/jobs/infrastructure-deployer.cjs"]
