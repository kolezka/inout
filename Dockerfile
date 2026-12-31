# syntax=docker/dockerfile:1
# One image for api, worker, migrate and backup. Runs as a non-root user.
FROM oven/bun:1.4.0-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/domain/package.json packages/domain/
COPY packages/contracts/package.json packages/contracts/
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY . .
RUN bun run scripts/build-web.ts

FROM oven/bun:1.4.0-slim
# pg_dump/pg_restore for the backup job; must match the server major version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-18 ca-certificates \
 || (apt-get install -y --no-install-recommends curl gnupg lsb-release \
     && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg \
     && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
     && apt-get update && apt-get install -y --no-install-recommends postgresql-client-18) \
 && rm -rf /var/lib/apt/lists/*
# Invoice PDFs: headless Chromium plus fonts covering Polish diacritics. poppler-utils reads received PDFs.
# xmllint from libxml2-utils checks invoice downloads against the bundled FA(3) schema offline.
# Inter, JetBrains Mono and EB Garamond serve the gallery templates; Geist is not packaged in Debian, so it is vendored.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-dejavu-core fonts-liberation2 fonts-inter fonts-jetbrains-mono fonts-ebgaramond fontconfig poppler-utils libxml2-utils \
 && rm -rf /var/lib/apt/lists/*
COPY assets/fonts/geist /usr/local/share/fonts/geist
RUN fc-cache -f
ENV CHROME_PATH=/usr/bin/chromium
RUN groupadd --system --gid 10001 inout && useradd --system --uid 10001 --gid inout --home-dir /app --shell /usr/sbin/nologin inout
WORKDIR /app
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/package.json ./
COPY --from=build --chown=root:root /app/apps ./apps
COPY --from=build --chown=root:root /app/packages ./packages
COPY --from=build --chown=root:root /app/integrations ./integrations
COPY --from=build --chown=root:root /app/db ./db
COPY --from=build --chown=root:root /app/scripts/migrate.ts /app/scripts/owner.ts ./scripts/
COPY --from=build --chown=root:root /app/ops/backup ./ops/backup
COPY --from=build --chown=root:root /app/dist/web ./dist/web
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["bun", "run", "apps/api/src/server.ts"]
