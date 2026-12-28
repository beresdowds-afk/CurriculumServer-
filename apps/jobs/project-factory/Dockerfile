# Specialist Cloud Run Job #1 — Project Factory (Independent Image)
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY packages ./packages
COPY server/csiime ./server/csiime
COPY apps/jobs/project-factory ./apps/jobs/project-factory
RUN npx esbuild apps/jobs/project-factory/index.ts --bundle --platform=node --format=cjs --packages=external --sourcemap --outfile=dist/jobs/project-factory.cjs

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder --chown=node:node /app/dist/jobs/project-factory.cjs ./dist/jobs/project-factory.cjs
USER node
CMD ["node", "dist/jobs/project-factory.cjs"]
