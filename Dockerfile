FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22.23.4-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/package.json /app/LICENSE ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist/web ./dist/web
COPY --from=build --chown=node:node /app/apps/api ./apps/api
COPY --from=build --chown=node:node /app/apps/worker ./apps/worker
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/scripts/migrate.ts /app/scripts/maintenance.ts /app/scripts/rotate-secrets.ts /app/scripts/docker-entrypoint.ts ./scripts/
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENTRYPOINT ["node", "--experimental-transform-types", "--disable-warning=ExperimentalWarning", "scripts/docker-entrypoint.ts"]
CMD ["web"]
