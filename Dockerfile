# Unified cloud-native image: serves both the Vite SPA and Express API on $PORT.
# Build once, run anywhere (AWS App Runner/ECS, Azure Container Apps, Cloud Run,
# Kubernetes, Railway, Render, Fly.io, or local Docker).

########################  1. build frontend  ##################################
FROM node:24-alpine AS web-build
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
ARG VITE_API_BASE=""
ENV VITE_API_BASE=$VITE_API_BASE
RUN npm run build

########################  2. prod backend deps  ###############################
FROM node:24-alpine AS api-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

########################  3. runtime  #########################################
FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    LOG_FORMAT=json

WORKDIR /app

# tini handles PID 1 reaping and forwards SIGTERM cleanly for graceful shutdown.
RUN apk add --no-cache tini

COPY --from=api-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node backend/src ./backend/src
COPY --chown=node:node backend/scripts ./backend/scripts
COPY --from=web-build --chown=node:node /app/frontend/dist ./frontend/dist

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--no-warnings", "backend/src/index.js"]
