# syntax=docker/dockerfile:1
#
# The dashboard (built once into static files) served by Caddy, which also
# forwards /api and /webhooks to the API, so both share one address and the
# login cookie stays first-party (step 4.10). Built from the repository root.

# ---- build the dashboard ------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# The website's address, for the links on the sign-up page.
ARG VITE_SITE_URL=https://debt.talosksa.com
ENV VITE_SITE_URL=$VITE_SITE_URL
RUN npm run build

# ---- serve it -----------------------------------------------------------------
FROM caddy:2-alpine
# Caddy listens on 8080, so it needs no special right to open a low port. Taking
# that right off the program lets it run as an unprivileged user with every
# right dropped (compose.yml).
RUN apk add --no-cache libcap \
 && setcap -r /usr/bin/caddy \
 && apk del libcap
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/web/dist /srv
