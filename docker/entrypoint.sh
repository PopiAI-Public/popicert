#!/bin/sh
# Arranque de PopiCert en el contenedor.
#
# Los valores secretos pueden llegar como ficheros (secretos de Docker Swarm en
# /run/secrets) en vez de como variables: así no pasan por el CI ni quedan en
# claro en la definición del stack. Para cada VAR de la lista, si existe
# VAR_FILE se lee el fichero y se exporta VAR.
#
# DATABASE_URL se puede montar con DATABASE_PASSWORD_FILE (el mismo secreto que
# usa el contenedor de PostgreSQL) más DATABASE_HOST, DATABASE_USER y
# DATABASE_NAME.
#
# Después aplica las migraciones pendientes y arranca la app. Con
# MIGRATIONS=wait no las aplica: espera a que otro (el admin) las aplique. Es
# lo que hace la web pública, que entra con un usuario de solo lectura.
set -eu

# Con ADMIN_AUTH=tailscale la identidad llega en una cabecera que solo es de fiar
# si nadie más que `tailscale serve` habla con la app: tiene que escuchar en
# 127.0.0.2 (ver docker/admin-entrypoint.sh). Si no, no arranca.
# HOSTNAME es la variable de entorno de Next (la imagen la fija a 0.0.0.0), no la del shell.
# shellcheck disable=SC3028
if [ "${ADMIN_AUTH:-}" = "tailscale" ] && [ "${HOSTNAME:-}" != "127.0.0.2" ]; then
  echo "popicert: con ADMIN_AUTH=tailscale la app solo puede escuchar en 127.0.0.2 (imagen -admin)" >&2
  exit 1
fi

for var in POPICERT_SIGNING_KEY DATABASE_URL MIGRATION_DATABASE_URL; do
  eval "file=\${${var}_FILE:-}"
  if [ -n "$file" ]; then
    if [ ! -r "$file" ]; then
      echo "popicert: no se puede leer ${var}_FILE ($file)" >&2
      exit 1
    fi
    value=$(cat "$file")
    export "$var=$value"
    unset "${var}_FILE"
  fi
done

if [ -n "${DATABASE_PASSWORD_FILE:-}" ] && [ -z "${DATABASE_URL:-}" ]; then
  if [ ! -r "$DATABASE_PASSWORD_FILE" ]; then
    echo "popicert: no se puede leer DATABASE_PASSWORD_FILE ($DATABASE_PASSWORD_FILE)" >&2
    exit 1
  fi
  password=$(cat "$DATABASE_PASSWORD_FILE")
  # Sin codificar en la URL: solo letras, números, - y _ (lo que genera
  # scripts/popicert-generar-claves.sh en base64url).
  case "$password" in
    *[!A-Za-z0-9_-]*|"")
      echo "popicert: la contraseña de la base de datos solo puede tener letras, números, - y _" >&2
      exit 1
      ;;
  esac
  export DATABASE_URL="postgresql://${DATABASE_USER:-popicert}:${password}@${DATABASE_HOST:-db}:${DATABASE_PORT:-5432}/${DATABASE_NAME:-popicert}"
  unset password DATABASE_PASSWORD_FILE
fi

prisma="node node_modules/prisma/build/index.js"
if [ "${MIGRATIONS:-apply}" = "wait" ]; then
  # Hasta 10 minutos: el admin arranca a la vez (y tiene que conectar a Tailscale).
  i=0
  until $prisma migrate status >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 120 ]; then
      echo "popicert: la base de datos sigue con migraciones pendientes (¿arranca el admin?)" >&2
      exit 1
    fi
    sleep 5
  done
else
  $prisma migrate deploy
  # La contraseña del rol de solo lectura de la web pública, si se da.
  if [ -n "${WEB_DATABASE_PASSWORD_FILE:-}" ]; then
    node /app/docker/web-db-password.mjs
  fi
fi
exec node node_modules/next/dist/bin/next start "$@"
