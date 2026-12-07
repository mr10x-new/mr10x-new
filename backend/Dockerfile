# M-08: multi-stage build — native toolchain only in the builder, reproducible
# install from the lockfile, non-root runtime, production mode.
FROM node:20-alpine AS deps
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:20-alpine
ENV NODE_ENV=production
# su-exec: tiny setuid helper so the entrypoint can drop from root to node.
RUN apk add --no-cache su-exec
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY backend/package.json ./
COPY backend/src ./src
COPY backend/docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY frontend /frontend
# Fallback data dir when no Railway volume is mounted (db.js: ../../data → /data)
RUN mkdir -p /data && chown -R node:node /app /frontend /data \
 && chmod 755 /usr/local/bin/entrypoint.sh
EXPOSE 4000
# The container starts as root; entrypoint.sh chowns the mounted volume
# (RAILWAY_VOLUME_MOUNT_PATH or /data) and execs the server as `node`.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "src/server.js"]
