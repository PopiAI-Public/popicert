// Tests contra una PostgreSQL real con las migraciones aplicadas.
// En local: `docker compose up -d db` y DATABASE_URL en .env. En la CI siempre se ejecutan.
import { afterAll, describe, expect, it } from "vitest";

const url = process.env.DATABASE_URL;
if (process.env.CI && !url) {
  throw new Error("En la CI los tests de integración necesitan DATABASE_URL.");
}

describe.skipIf(!url)("base de datos", async () => {
  const { getPrisma, isDatabaseReachable } = await import("@/lib/db");

  afterAll(async () => {
    await getPrisma().$disconnect();
  });

  it("es accesible", async () => {
    expect(await isDatabaseReachable()).toBe(true);
  });

  it("tiene las migraciones aplicadas (registro de auditoría)", async () => {
    const prisma = getPrisma();
    const entry = await prisma.auditLog.create({
      data: { actorEmail: "test@popiai.es", action: "test.integration", details: { ok: true } },
    });
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    await prisma.auditLog.delete({ where: { id: entry.id } });
  });

  it("popicert_web, el rol de la web pública, solo puede leer, también las tablas nuevas", async () => {
    const prisma = getPrisma();
    await prisma.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS test_rol_web (id int)");
    try {
      const rows = await prisma.$queryRawUnsafe<{ table_name: string; can_read: boolean; can_write: boolean }[]>(`
        SELECT table_name,
               has_table_privilege('popicert_web', format('public.%I', table_name), 'SELECT') AS can_read,
               has_table_privilege('popicert_web', format('public.%I', table_name), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS can_write
        FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
      expect(rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(["credential", "status_list", "audit_log", "test_rol_web"]));
      for (const row of rows) expect(row, row.table_name).toMatchObject({ can_read: true, can_write: false });
      const [role] = await prisma.$queryRawUnsafe<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }[]>(
        "SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'popicert_web'",
      );
      expect(role).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
    } finally {
      await prisma.$executeRawUnsafe("DROP TABLE test_rol_web");
    }
  });
});
