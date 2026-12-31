FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci

FROM deps AS dev
ENV NODE_ENV=development
EXPOSE 8686
CMD ["npm", "run", "dev"]

# Mock IdP + resource API (SSO demo) and mock Salesforce. Pick which one runs via the
# command (docker-compose.dev.yml) or the host's start command, e.g.
# `node external/idp-server.js` / `node external/resource-api-server.js`.
FROM deps AS mocks
COPY external ./external
EXPOSE 4000 4100 5000

FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY README.md ./
# Read at runtime by the Pub/Sub (gRPC) client; tsc only emits .js.
COPY proto ./proto
# storage/ is gitignored, so generate the file-io demo input at build time.
# chown so the app (running as `node`) can write the copies next to it.
COPY scripts/generate-big-file.mjs ./scripts/
COPY storage ./storage
RUN node scripts/generate-big-file.mjs && chown -R node:node storage

EXPOSE 8686
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:8686/healthz', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
CMD ["node", "--expose-gc", "dist/server.js"]
