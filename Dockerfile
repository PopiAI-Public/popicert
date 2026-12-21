# syntax=docker/dockerfile:1
# Imagen de PopiCert: un solo contenedor HTTP en el puerto 3000.
# Al arrancar aplica las migraciones pendientes y después sirve la app
# (docker/entrypoint.sh, que también lee los secretos de Docker Swarm).
#
# Dos variantes:
#   - `runner` (ghcr.io/popiai-public/popicert:vX.Y.Z): la web pública, o el
#     admin tras Cloudflare Access.
#   - `admin` (…:vX.Y.Z-admin): el admin tras Tailscale. Añade tailscaled y
#     arranca con docker/admin-entrypoint.sh (ver docs/despliegue.md).

FROM node:22-alpine AS base
# OpenSSL lo necesita el motor de migraciones de Prisma.
RUN apk add --no-cache openssl
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Dependencias completas, para compilar.
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Solo dependencias de producción, para la imagen final.
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npx next build

FROM base AS runner
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.next ./.next
COPY --chown=node:node package.json next.config.ts prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node public ./public
COPY --chmod=755 docker/entrypoint.sh ./docker/entrypoint.sh
COPY --chmod=644 docker/web-db-password.mjs ./docker/web-db-password.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/docker/entrypoint.sh"]

# Binarios de Tailscale de la imagen oficial, versión fija (son estáticos).
FROM tailscale/tailscale:v1.106.6 AS tailscale

FROM runner AS admin
USER root
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscale /usr/local/bin/
COPY --chmod=755 docker/admin-entrypoint.sh ./docker/admin-entrypoint.sh
# Estado del nodo de Tailscale: un volumen, para no registrarse de nuevo en cada arranque.
RUN install -d -o node -g node -m 700 /var/lib/tailscale
USER node
ENV ADMIN_AUTH=tailscale \
    TS_STATE_DIR=/var/lib/tailscale
# Además de la app, que tailscaled siga conectado.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.2:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
   && tailscale --socket=/tmp/tailscaled.sock status --peers=false >/dev/null
ENTRYPOINT ["/app/docker/admin-entrypoint.sh"]

# Sin --target, la imagen de siempre.
FROM runner
