FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS base
WORKDIR /app
RUN apk add --no-cache 'openssl>=3.5.10-r0' ca-certificates zlib=1.4-r0 \
    'busybox>=1.37.0-r35' 'busybox-binsh>=1.37.0-r35' 'ssl_client>=1.37.0-r35' \
    'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0'

FROM base AS dependencies
COPY package.json package-lock.json ./
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN npm ci

FROM dependencies AS build
COPY . .
RUN npm run build && npx tsc -p tsconfig.seed-build.json
RUN mkdir -p /state/admin /state/runtime && chown -R node:node /state

FROM build AS tooling
# COPY preserves clone permissions. The existing directories must be traversable too.
RUN chown -R node:node /app/docker /app/prisma /app/package.json
USER node
CMD ["node", "docker/initialize.mjs"]

FROM dependencies AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts

FROM base AS runner
# Runtime launches Node directly; exclude package managers and unused Debian tool paths.
# Alpine BusyBox retains multi-call applets; isolation depends on non-root/capability controls.
# Keep OS package metadata intact so vulnerability scanners report installed packages.
RUN rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/bin/mount /usr/bin/umount /usr/bin/nsenter /usr/bin/infocmp
ENV NODE_ENV=production
ENV PORT=5000
ENV DEPLOYMENT_MODE=production
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=build --chown=node:node /app/prisma/migrations ./prisma/migrations
COPY --from=build --chown=node:node /app/docker ./docker
COPY --from=build --chown=node:node /app/package.json ./package.json
USER node
EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s --retries=5 CMD ["node", "docker/health.mjs"]
ENTRYPOINT ["node", "docker/entrypoint.mjs"]
CMD ["node", "dist/server.js"]

# Untrusted binary extraction has no application credentials or outbound network.
FROM runner AS extractor
COPY --from=build --chown=node:node /app/node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz /app/ocr-data/eng.traineddata.gz
EXPOSE 5001
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s --retries=5 CMD ["node", "-e", "fetch('http://127.0.0.1:5001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/extraction/server.js"]
CMD []

# Preserve the API as the default docker build target.
FROM runner AS final
