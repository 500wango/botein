# syntax=docker/dockerfile:1

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts ./
COPY web ./web
COPY server ./server
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npm install -g tsx@4.19.3 \
    && npm cache clean --force

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3187

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server

RUN chown -R node:node /app
USER node

EXPOSE 3187

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3187) + '/api/v2/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["tsx", "server/index.ts"]
