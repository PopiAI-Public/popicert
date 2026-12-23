# Despliegue en link (servidores de PopiAI)

PopiCert corre en **link**, uno de los servidores de PopiAI (repo privado
`PopiAI/Popi-AI-servers`, Docker Swarm). Como estucas, el stack vive en este
repo (`deploy/link/stack.yml`) y lo despliega su propio CI
(`.github/workflows/deploy.yml`) al publicar una versión.

```
 Internet ──► Cloudflare (cert.popiai.es, custom hostname) ──────► túnel «link»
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
| `popicert-web` | La web pública. **Sin admin y sin la clave de firma**: solo tiene la clave pública (`POPICERT_PUBLIC_KEY`), verifica pero no puede firmar. Entra en la base de datos con `popicert_web`, **de solo lectura**, y no aplica migraciones (`MIGRATIONS=wait`): espera a que las aplique el admin. | `public` (la de cloudflared) y `popicert` |
| `popicert-admin` | El admin. Imagen `vX.Y.Z-admin`: `tailscaled` + `tailscale serve` + la app escuchando **solo en 127.0.0.2**. Firma y revoca, aplica las migraciones y pone la contraseña de `popicert_web`. | `popicert` (con salida a internet, para Tailscale) |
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
- **Todo en un contenedor, escuchando en 127.0.0.2.** La cabecera solo es de
  fiar si nadie más que `tailscale serve` puede hablar con la app. Un
  contenedor aparte en la red del stack no valdría: cualquiera en esa red
  podría mandar la cabecera. Y no vale 127.0.0.1: `tailscaled` en modo usuario
  reenvía ahí las conexiones que llegan a la IP de Tailscale del nodo, así que
  alguien del tailnet con acceso al puerto 3000 hablaría con la app sin pasar
  por `serve`. La app se niega a arrancar con `ADMIN_AUTH=tailscale` si no
  escucha en 127.0.0.2.
- **La web pública solo lee.** Sin la clave de firma no puede firmar, pero con
  permisos de escritura en la base de datos podría deshacer revocaciones
  (volviendo a poner una lista de estado firmada antigua) o cambiar lo que el
  admin firmará después. Por eso entra con `popicert_web`, que solo tiene `SELECT`.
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
npm run keygen -- https://cert.popiai.es
#  1. La semilla, al gestor de contraseñas («PopiCert · producción»).
#  2. Desde allí (portapapeles), a Swarm:
pbpaste | tr -d '\n' | docker --context link secret create popicert_signing_key -
pbcopy </dev/null
#  3. La clave pública (z6Mk…), a deploy/link/link.env (POPICERT_PUBLIC_KEY). No es secreta.

# Contraseñas de la base de datos: solo letras, números, - y _.
# La del dueño del esquema (admin, migraciones, volcados)…
openssl rand 24 | openssl base64 -A | tr '+/' '-_' | tr -d '=' \
  | docker --context link secret create popicert_db_password -
# …y la de popicert_web, el rol de solo lectura de la web pública. Se la pone
# el admin al arrancar, tras las migraciones.
openssl rand 24 | openssl base64 -A | tr '+/' '-_' | tr -d '=' \
  | docker --context link secret create popicert_web_db_password -
```

Las contraseñas de la base de datos no hace falta guardarlas: la leen los
contenedores de los propios secretos, y para restaurar se usa el socket local.
Para cambiar la de `popicert_web`, crear el secreto con otro nombre, apuntarlo
en el stack y desplegar.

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
   El nodo del admin no necesita llegar a nada del tailnet. **Al nodo del admin
   no se le puede dar más que `tcp:443`**, tampoco con reglas generales como
   `*:*`: aunque la app ya no escucha donde reenvía `tailscaled`, es la primera
   barrera. Se comprueba en el paso 7.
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
- Secreto `DEPLOY_SSH_KEY` **del environment** (no del repositorio): la clave
  privada de `deploy-popicert`, un par propio de este repo (la pública está en
  `servers/link/inventory/group_vars/all.yml` de Popi-AI-servers). No es la de
  Popi-AI-servers ni la de estucas: cada repo tiene la suya para poder
  revocarlas por separado. Release no le pasa a Deploy los secretos del
  repositorio.
- Variables `TS_OAUTH_CLIENT_ID` y `TS_AUDIENCE` (de la identidad federada),
  `LINK_HOST` (`100.77.96.88`) y `LINK_KNOWN_HOSTS` (la línea de
  `servers/link/known_hosts` de Popi-AI-servers).
- *Required reviewers*: no hacen falta (ver abajo). Si se activan, cada
  despliegue espera a que alguien lo apruebe.

**Quién puede desplegar lo decide el ruleset de tags**, no una aprobación:
crear un tag `vX.Y.Z` despliega ese commit en el contenedor que tiene la clave
de firma, así que solo pueden crearlos quienes mantienen el proyecto. En
*Settings → Rules → Rulesets*, «Tags de versión (despliegue)»:

- tags `refs/tags/v*`, activo;
- prohibido crear, mover (`update`, `non_fast_forward`) y borrar;
- solo se lo saltan los admins del repo (*Repository admin*, siempre).

Así nadie más despliega, y un tag ya publicado no se puede mover a otro commit
para cambiar lo que se despliega. Si alguien más necesita publicar versiones,
se le hace admin o se le añade al bypass: no se relaja el ruleset.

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
tailnet: tiene que devolver tu email. Y comprobar que la identidad no se puede
falsificar:

```bash
admin=popicert-admin.<tailnet>.ts.net
# Una cabecera puesta a mano no cuenta: tiene que devolver tu email, no el falso.
curl -s -H 'Tailscale-User-Login: otro@popiai.es' "https://$admin/api/admin/whoami"
# Saltándose `tailscale serve` (al puerto de la app, por la IP del nodo): no tiene que conectar.
curl -s --max-time 5 -H "Host: $admin" -H 'Tailscale-User-Login: otro@popiai.es' \
  "http://$(tailscale ip -4 popicert-admin):3000/api/admin/whoami" && echo "MAL: responde"
```

### 8. Cloudflare (cuenta del túnel `link`) e IONOS

`popiai.es` sigue en IONOS y no se mueve a Cloudflare: de él cuelga el correo
de Google (MX, SPF, DKIM, DMARC), que así no se toca. `cert.popiai.es` entra
por **Cloudflare for SaaS**, y en IONOS solo hay **un registro**.

La única zona de la cuenta de Cloudflare del túnel `link` es `roostwood.app`
(la de estucas), así que el origen de reserva cuelga de ella:
**`cert-origin.roostwood.app`**. Nadie lo ve: los visitantes solo ven
`cert.popiai.es`, y el certificado TLS es para ese nombre. Pero
`cert.popiai.es` depende de ese registro: **no se puede borrar**, ni mover la
zona `roostwood.app` de cuenta, sin dejar PopiCert sin web. Hay que anotarlo
también en la documentación de Popi-AI-servers (`docs/stacks/cloudflared.md`
y `docs/stacks/popicert.md`).

1. **En Cloudflare**, zona `roostwood.app`: el registro `cert-origin`, con
   proxy, hacia el túnel `link` (se crea al añadir su *Public hostname*:
   `cert-origin.roostwood.app` → `HTTP` → `popicert-web:3000`).
2. *SSL/TLS → Custom Hostnames* (zona `roostwood.app`): origen de reserva
   `cert-origin.roostwood.app`, y el custom hostname `cert.popiai.es` con
   validación HTTP.
3. Que el túnel reconozca `cert.popiai.es`. cloudflared elige la regla por el
   `Host` de la petición, y con Cloudflare for SaaS llega `cert.popiai.es`, no
   el del origen de reserva: sin una regla para ese nombre, cae en la regla
   final del túnel (un 404 de cloudflared, no de la app). En orden:
   1. En el panel, *Public hostname* `cert.popiai.es` → `HTTP` →
      `popicert-web:3000`. Puede que no lo deje, porque `popiai.es` no es una
      zona de la cuenta.
   2. Si no deja, la misma regla por la API de configuración del túnel
      (`PUT /accounts/<cuenta>/cfd_tunnel/<túnel>/configurations`), copiando
      antes las reglas que ya tiene para no perderlas. La regla de ingress no
      crea DNS, así que no necesita la zona.
   3. Si tampoco, que la regla final del túnel (hoy `http_status:404`) vaya a
      `popicert-web:3000`. Solo llegan ahí los custom hostnames de SaaS (los
      nombres de `roostwood.app` tienen su regla), así que el único efecto es
      que PopiCert recibe esas peticiones.

   Se comprueba con `curl -sI https://cert.popiai.es/api/health`: tiene que
   dar el 200 de la app.
4. **En IONOS**, el único registro: CNAME `cert` → `cert-origin.roostwood.app`.
   Cuando el custom hostname pase a activo, Cloudflare emite el certificado.
5. HSTS para el custom hostname (*SSL/TLS → Edge Certificates*).

## Actualizar o volver atrás

- **Actualizar**: etiquetar una versión nueva. El deploy hace antes un volcado
  (`antes-de-vX.Y.Z.dump` en el volumen de la base de datos), por si una
  migración sale mal.
- **Volver a una versión anterior**: *Actions → Deploy → Run workflow*,
  lanzado **desde el tag** de esa versión (en *Use workflow from*: el
  environment `link` solo admite tags) y con esa versión. Si la nueva aplicó migraciones, restaurar antes el volcado
  `antes-de-…` (con la app parada:
  `pg_restore --clean -U popicert -d popicert <volcado>` dentro de
  `popicert-db`).

## Comprobar desde fuera

```bash
curl -s https://cert.popiai.es/api/health
curl -s https://cert.popiai.es/.well-known/did.json   # el DID y la clave pública
curl -s -o /dev/null -w '%{http_code}\n' https://cert.popiai.es/admin      # 404
```

Y, sin estar en el tailnet, `popicert-admin.<tailnet>.ts.net` no resuelve ni responde.
