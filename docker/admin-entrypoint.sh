#!/bin/sh
# Arranque del admin de PopiCert detrás de Tailscale (imagen `-admin`).
#
# Todo en un contenedor, a propósito:
#   - tailscaled en modo usuario (sin /dev/net/tun ni privilegios), con su
#     estado en TS_STATE_DIR (un volumen: el nodo no se registra de nuevo en
#     cada reinicio);
#   - `tailscale serve` publica la app en https://<TS_HOSTNAME>.<tailnet>.ts.net
#     con el certificado de Tailscale, y le añade la identidad de quien entra
#     (Tailscale-User-Login);
#   - la app escucha SOLO en 127.0.0.2: nadie más que `tailscale serve` puede
#     hablarle, así que nadie puede falsificar esa cabecera. Por eso no puede
#     ser un contenedor aparte en la red del stack.
#
# 127.0.0.2 y no 127.0.0.1: en modo usuario, la pila de red de tailscaled
# reenvía a 127.0.0.1:<puerto> las conexiones que llegan a la IP de Tailscale
# del nodo. Con la app en 127.0.0.1, alguien del tailnet que pudiera llegar al
# puerto 3000 hablaría con ella sin pasar por `serve` y podría mandar un
# Tailscale-User-Login falso. A 127.0.0.2 no reenvía nada.
set -eu

: "${TS_HOSTNAME:?Falta TS_HOSTNAME (p. ej. popicert-admin)}"
: "${TS_AUTHKEY_FILE:?Falta TS_AUTHKEY_FILE (secreto con la clave de autenticación de Tailscale)}"
: "${TS_STATE_DIR:=/var/lib/tailscale}"
socket=/tmp/tailscaled.sock

if [ "${ADMIN_AUTH:-}" != "tailscale" ]; then
  echo "popicert-admin: esta imagen exige ADMIN_AUTH=tailscale" >&2
  exit 1
fi

tailscaled --tun=userspace-networking --statedir="$TS_STATE_DIR" --socket="$socket" &

i=0
until [ -S "$socket" ]; do
  i=$((i + 1))
  if [ "$i" -gt 30 ]; then
    echo "popicert-admin: tailscaled no arranca" >&2
    exit 1
  fi
  sleep 1
done

# La clave solo hace falta la primera vez; luego vale el estado guardado.
tailscale --socket="$socket" up \
  --auth-key="file:${TS_AUTHKEY_FILE}" \
  --hostname="$TS_HOSTNAME" \
  ${TS_TAGS:+--advertise-tags="$TS_TAGS"}

# HTTPS en el 443 del nodo → la app en 127.0.0.2:3000. `serve reset` borra
# también cualquier Funnel que se hubiera activado a mano: aquí nunca hay Funnel.
tailscale --socket="$socket" serve reset
tailscale --socket="$socket" serve --bg --https=443 "http://127.0.0.2:${PORT:-3000}"

export HOSTNAME=127.0.0.2
exec /app/docker/entrypoint.sh --hostname 127.0.0.2
