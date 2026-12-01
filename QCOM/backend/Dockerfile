# ==============================================================================
# QCOM Backend — Provider-Neutral Production / Cloud Staging Container Image
# ==============================================================================
# Build context: QCOM/backend
#   docker build -f QCOM/backend/Dockerfile -t qcom-backend:staging QCOM/backend
#
# Security & Operational Guarantees:
#   - Multi-stage minimal node:22-alpine image
#   - Zero devDependencies (no tsx, typescript, pg-mem) in final runtime layer
#   - Zero embedded dotenv files, secrets, tests, or operational docs
#   - Non-root execution (USER node, UID 1000)
#   - Direct Node PID 1 execution for clean SIGTERM graceful shutdown drain
#   - No automatic schema migration at API startup (run dist/scripts/migrate.js out-of-band)

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations

RUN npm run build:dist

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/migrations ./migrations

RUN chown -R node:node /app
USER node

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/server.js"]
