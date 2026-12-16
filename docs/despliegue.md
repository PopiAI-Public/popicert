# Despliegue en link (servidores de PopiAI)

PopiCert corre en **link**, uno de los servidores de PopiAI (repo privado
`PopiAI/Popi-AI-servers`, Docker Swarm). Como estucas, el stack vive en este
repo (`deploy/link/stack.yml`) y lo despliega su propio CI
(`.github/workflows/deploy.yml`) al publicar una versión.

```
 Internet ──► Cloudflare (certificados.popiai.es, custom hostname) ──► túnel «link»
                                                                         │ red public
                                                              popicert-web :3000   (solo verifica)
                                                                         │ red popicert
 Tailnet ──► https://popicert-admin.<tailnet>.ts.net ──► popicert-admin  │ (firma y revoca)
             (tailscale serve, identidad de quien entra)                 │
                                                              popicert-db, db-dump ──► pg-dumps ──► Duplicati
```

## Las piezas

| Servicio | Qué es | Redes |
|---|---|---|
| `popicert-web` | La web pública. **Sin admin y sin la clave de firma**: solo tiene la clave pública (`POPICERT_PUBLIC_KEY`), verifica pero no puede firmar. | `public` (la de cloudflared) y `popicert` |
| `popicert-admin` | El admin. Imagen `vX.Y.Z-admin`: `tailscaled` + `tailscale serve` + la app escuchando **solo en 127.0.0.1**. Firma y revoca. | `popicert` (con salida a internet, para Tailscale) |
| `popicert-db` | PostgreSQL 17, volumen `db-data`. | `popicert` |
| `db-dump` | `pg_dump` diario al volumen compartido `pg-dumps` (30 días), que copia Duplicati. | `popicert` |

### Por qué el admin va así

- **Solo en el tailnet.** Nada del admin está en la red `public`, así que no se
  puede llegar a él desde internet aunque alguien toque las rutas del túnel.
- **Con identidad por persona.** `tailscale serve` añade `Tailscale-User-Login`
  (el email con el que la persona entra en Tailscale) y borra esa cabecera si
  la manda el cliente; a los nodos con tag y al tráfico de Funnel no se la
  pone. La app (`ADMIN_AUTH=tailscale`) exige que ese email esté en
  `ADMIN_EMAILS` y lo apunta en la auditoría.
- **Todo en un contenedor, escuchando en 127.0.0.1.** La cabecera solo es de
  fiar si nadie más que `tailscale serve` puede hablar con la app. Un
  contenedor aparte en la red del stack no valdría: cualquiera en esa red
  podría mandar la cabecera.
- La protección CSRF, los límites y el resto de barreras de `docs/seguridad.md`
  siguen igual.

## Alta (una vez)

### 1. Imagen pública en GHCR

GitHub crea el paquete privado aunque el repo sea público. En
github.com/orgs/PopiAI-Public/packages/container/package/popicert, *Package
settings → Change visibility → Public*. El deploy lo comprueba antes de
empezar.

### 2. Claves (en tu Mac, con `docker --context link` configurado)

Ninguna pasa por el CI, por el repo ni por un chat. Se crean como secretos de
Swarm, que Docker guarda cifrados.

```bash
# Clave de firma. Imprime el DID, la clave pública y la semilla.
npm run keygen -- https://certificados.popiai.es
#  1. La semilla, al gestor de contraseñas («PopiCert · producción»).
#  2. Desde allí (portapapeles), a Swarm:
pbpaste | tr -d '\n' | docker --context link secret create popicert_signing_key -
pbcopy </dev/null
#  3. La clave pública (z6Mk…), a deploy/link/link.env (POPICERT_PUBLIC_KEY). No es secreta.

# Contraseña de la base de datos: solo letras, números, - y _.
openssl rand 24 | openssl base64 -A | tr '+/' '-_' | tr -d '=' \
  | docker --context link secret create popicert_db_password -
```

La contraseña de la base de datos no hace falta guardarla: la leen los
contenedores del propio secreto, y para restaurar se usa el socket local.

### 3. Tailscale

En la consola de Tailscale:

1. **DNS**: MagicDNS y *HTTPS Certificates* activados (para `tailscale serve`).
   Anotar el *Tailnet name*: el admin será `popicert-admin.<tailnet>.ts.net`.
2. **Política** (`tagOwners` y `grants`):
   ```jsonc
   "tagOwners": { "tag:popicert-admin": ["autogroup:admin"] },
   "grants": [
     // Quién puede abrir el admin (la app además exige que su email esté en ADMIN_EMAILS).
     { "src": ["autogroup:member"], "dst": ["tag:popicert-admin"], "ip": ["tcp:443"] },
   ],
   ```
   El nodo del admin no necesita llegar a nada del tailnet.
3. **Clave de autenticación** (*Settings → Keys → Generate auth key*): no
   reutilizable, preautorizada y con el tag `tag:popicert-admin`. Directa a Swarm:
   ```bash
   pbpaste | tr -d '\n' | docker --context link secret create popicert_ts_authkey -
   pbcopy </dev/null
   ```
   Solo se usa en el primer arranque: después vale el estado del volumen `ts-state`.
4. **Identidad federada para el CI** (*Settings → Trust credentials*): emisor
   GitHub, sujeto
   `repo:PopiAI-Public@315242198/popicert@1474251711:environment:link`,
   alcance `auth_keys` (escritura), tag `tag:ci`. Es el sujeto inmutable (IDs de
   la org y del repo), como el de Popi-AI-servers. La política ya deja a
   `tag:ci` llegar a link por `tcp:22`.

### 4. Usuario de despliegue en link

En `PopiAI/Popi-AI-servers` (PR del usuario `deploy-popicert`):
`make apply SERVER=link TAGS=docker`. Solo puede ejecutar
`docker system dial-stdio`: el CI habla con Docker, no abre sesión.

### 5. Environment `link` en este repo

*Settings → Environments → link*:

- **Deployment branches and tags**: solo tags `v*.*.*`.
- Secreto `DEPLOY_SSH_KEY`: la clave privada de `deploy-popicert`.
- Variables `TS_OAUTH_CLIENT_ID` y `TS_AUDIENCE` (de la identidad federada),
  `LINK_HOST` (`100.77.96.88`) y `LINK_KNOWN_HOSTS` (la línea de
  `servers/link/known_hosts` de Popi-AI-servers).

### 6. `deploy/link/link.env`

`POPICERT_PUBLIC_KEY`, `POPICERT_ADMIN_HOST` (`popicert-admin.<tailnet>.ts.net`)
y `POPICERT_ADMIN_EMAILS` (los emails con los que entráis en Tailscale). Commit
a `main`.

### 7. Primera versión

Etiquetar `vX.Y.Z` en `main`. *Release* publica las dos imágenes y llama a
*Deploy*. Comprobar:

```bash
docker --context link service ls --filter label=com.docker.stack.namespace=popicert
docker --context link service logs --tail 50 popicert_popicert-admin
```

Abrir `https://popicert-admin.<tailnet>.ts.net/api/admin/whoami` desde el
tailnet: tiene que devolver tu email.

### 8. Cloudflare (cuenta del túnel `link`) e IONOS

`popiai.es` sigue en IONOS (no se mueve a Cloudflare), así que
`certificados.popiai.es` entra por **Cloudflare for SaaS**:

1. Una zona de PopiAI en la cuenta de Cloudflare del túnel `link`, que hace de
   proveedora. En ella, un registro para el origen de reserva (p. ej.
   `certificados-origin.<zona>`), con proxy, hacia el túnel.
2. *SSL/TLS → Custom Hostnames*: origen de reserva ese registro, y el custom
   hostname `certificados.popiai.es` (validación HTTP).
3. En el túnel `link`, *Public hostname*: `certificados.popiai.es` →
   `HTTP` → `popicert-web:3000`.
4. **En IONOS**: CNAME `certificados` → el origen de reserva. Cuando el custom
   hostname pase a activo, Cloudflare emite el certificado.
5. HSTS para el custom hostname (*SSL/TLS → Edge Certificates*).

## Actualizar o volver atrás

- **Actualizar**: etiquetar una versión nueva. El deploy hace antes un volcado
  (`antes-de-vX.Y.Z.dump` en el volumen de la base de datos), por si una
  migración sale mal.
- **Volver a una versión anterior**: *Actions → Deploy → Run workflow* con esa
  versión. Si la nueva aplicó migraciones, restaurar antes el volcado
  `antes-de-…` (con la app parada:
  `pg_restore --clean -U popicert -d popicert <volcado>` dentro de
  `popicert-db`).

## Comprobar desde fuera

```bash
curl -s https://certificados.popiai.es/api/health
curl -s https://certificados.popiai.es/.well-known/did.json   # el DID y la clave pública
curl -s -o /dev/null -w '%{http_code}\n' https://certificados.popiai.es/admin      # 404
```

Y, sin estar en el tailnet, `popicert-admin.<tailnet>.ts.net` no resuelve ni responde.
