// Pone al rol de solo lectura de la web pública (popicert_web) la contraseña
// del fichero WEB_DATABASE_PASSWORD_FILE. Lo ejecuta el entrypoint del admin
// tras las migraciones, con el usuario dueño del esquema: así la contraseña
// solo está en un secreto de Swarm, y para cambiarla basta con cambiar el
// secreto y volver a desplegar.
import { readFileSync } from "node:fs";
import pg from "pg";

const password = readFileSync(process.env.WEB_DATABASE_PASSWORD_FILE, "utf8").trim();
// ALTER ROLE no admite parámetros: solo caracteres que no hace falta escapar.
if (!/^[A-Za-z0-9_-]{16,}$/.test(password)) {
  console.error("popicert: la contraseña de popicert_web tiene que tener 16 o más letras, números, - o _");
  process.exit(1);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query(`ALTER ROLE popicert_web PASSWORD '${password}'`);
  console.log("popicert: contraseña de popicert_web al día");
} finally {
  await client.end();
}
