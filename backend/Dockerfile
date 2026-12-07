FROM node:20-alpine
# H-05: production mode — Express never renders stack traces to clients
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY backend/package.json .
RUN npm install --omit=dev
COPY backend/src ./src
# cache-bust: 2026-11-22-v4
COPY frontend /frontend
EXPOSE 4000
CMD ["node", "src/server.js"]
