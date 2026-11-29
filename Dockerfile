# ---- build ----
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY . .
RUN npm run build:node

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production PORT=8787 DATA_DIR=/data
WORKDIR /app
# ioredis is only needed for STORAGE=redis; install it so the image supports every mode.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --omit=dev ioredis@6 && npm cache clean --force
COPY --from=build /app/dist/node/server.mjs ./server.mjs
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "server.mjs"]
