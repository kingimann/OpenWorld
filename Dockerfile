# OpenWorld dedicated server. See DEDICATED.md.
#   docker compose up -d        (uses docker-compose.yml)
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && mkdir -p /data && chown node:node /data
COPY . .
ENV NODE_ENV=production PORT=10000 DATA_DIR=/data
VOLUME /data
EXPOSE 10000
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT}/health >/dev/null || exit 1
CMD ["node", "server.js"]
