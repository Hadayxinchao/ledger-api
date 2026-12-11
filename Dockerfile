# syntax=docker/dockerfile:1.7
# One image, several roles: API (default), webhook worker, migrations, reconciliation job.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache tini
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
# Numeric uid (the "node" user) so Kubernetes can verify runAsNonRoot.
USER 1000:1000
EXPOSE 3000 9091
# tini forwards SIGTERM so the API and worker can shut down gracefully.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
