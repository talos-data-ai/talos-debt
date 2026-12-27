# syntax=docker/dockerfile:1
#
# One image for the API, the scheduler and the Najiz worker (they share the
# same code), plus the database tools for the one-off setup jobs (migrations,
# login roles). Built from the repository root: see deploy/compose.yml.

# ---- build: compile TypeScript ------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY api/ ./
RUN npm run build

# ---- runtime -------------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NPM_CONFIG_UPDATE_NOTIFIER=false

# psql (15 or newer) and openssl for the setup jobs; tini so Node gets stop signals.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates openssl postgresql-client tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
# Production packages only, then Chromium and its system libraries (the filing
# pack PDF and the Najiz robot), readable by the unprivileged user.
RUN npm ci --omit=dev --no-audit --no-fund \
 && npx playwright install --with-deps chromium \
 && chmod -R a+rX /ms-playwright \
 && npm cache clean --force \
 && rm -rf /var/lib/apt/lists/* /root/.cache

COPY --from=build /app/api/dist ./dist
# The authorization letter template. letter.ts finds it two folders above its
# own file, which is dist/assets once compiled, so it is copied to both places.
COPY api/assets ./assets
COPY api/assets ./dist/assets
# For the setup jobs only: migrations, login roles and their scripts.
COPY db /app/db
COPY scripts /app/scripts
COPY deploy/scripts /app/deploy/scripts

# The image's own unprivileged user (uid 1000). Compose also runs it read-only.
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/src/server.js"]
