// MCP del admin de punta a punta: mensaje JSON-RPC → herramienta → base de datos.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SEED_A } from "@/lib/ob/testing";
import { exampleFonts, exampleSvg } from "@/lib/templates/testing";

const url = process.env.DATABASE_URL;
if (process.env.CI && !url) {
  throw new Error("En la CI los tests de integración necesitan DATABASE_URL.");
}

const PUBLIC_URL = "https://cert.popiai.es";
const ADMIN_HOST = "popicert-admin.example.ts.net";
const EMAIL = "luismi@popiai.es";

describe.skipIf(!url)("MCP del admin", async () => {
  Object.assign(process.env, { PUBLIC_URL, ADMIN_HOST, ADMIN_AUTH: "tailscale", ADMIN_EMAILS: EMAIL, POPICERT_SIGNING_KEY: TEST_SEED_A });
  const { resetConfigCache } = await import("@/lib/config");
  resetConfigCache();
  const { getPrisma } = await import("@/lib/db");
  const prisma = getPrisma();
  const { prepareTemplate } = await import("@/lib/templates/prepare");
  const { createTemplate } = await import("@/lib/templates/repository");
  const route = await import("@/app/api/admin/mcp/route");

  const reset = () =>
    prisma.$executeRawUnsafe(
      "TRUNCATE credential, achievement, badge_image, status_entry, status_list, template_font, template_version, template, audit_log RESTART IDENTITY CASCADE",
    );
  beforeEach(reset);
  afterAll(async () => {
    await reset();
    await prisma.$disconnect();
  });

  let nextId = 1;
  /** Llama a una herramienta como lo haría un agente. Devuelve el resultado ya parseado, o el texto del error. */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; value: unknown }> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
    const response = await route.POST(
      new Request(`https://${ADMIN_HOST}/api/admin/mcp`, {
        method: "POST",
        body,
        headers: { host: ADMIN_HOST, "content-type": "application/json", "mcp-protocol-version": "2025-06-18", "tailscale-user-login": EMAIL },
      }),
      undefined,
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as { result: { isError: boolean; content: { text: string }[] } };
    const text = result.content[0]!.text;
    return { isError: result.isError, value: result.isError ? text : JSON.parse(text) };
  }

  async function setup() {
    // Con un campo privado (el DNI), para ver que el agente no lo recibe sin pedirlo.
    const prepared = await prepareTemplate({ svg: exampleSvg().replace("{{nombre}}", "{{nombre}} · DNI {{dni}}"), fonts: await exampleFonts(), publicUrl: PUBLIC_URL });
    const { versionId } = await createTemplate(prisma, { name: "Diploma estándar", prepared, actorEmail: EMAIL });
    const { value } = await call("crear_formacion", {
      nombre: "IA generativa para pymes",
      descripcion: "Formación presencial.",
      criterios: "Asistir a la formación completa.",
      horas: 8,
      plantillaVersionId: versionId,
      valoresFormacion: { fecha: "27 de noviembre de 2026", lugar: "Valencia" },
    });
    return (value as { formacion: { id: string } }).formacion.id;
  }

  it("de la formación a la tanda emitida, oculta y revocada, todo auditado como MCP", async () => {
    const id = await setup();

    const formacion = (await call("ver_formacion", { formacionId: id })).value as { camposAsistente: { clave: string; obligatorio: boolean }[]; plantilla: unknown };
    expect(formacion.camposAsistente).toContainEqual(expect.objectContaining({ clave: "nombre", obligatorio: true }));
    expect(formacion).not.toHaveProperty("templateVersion"); // Sin el SVG entero.

    // Uno suelto; repetirlo devuelve el mismo.
    const issued = (await call("emitir_certificado", { formacionId: id, valores: { nombre: "Ana Pérez" }, email: "ana@example.com" })).value as { status: string; certificate: { id: string; code: string; issuedBy: string } };
    expect(issued.status).toBe("issued");
    expect(issued.certificate.issuedBy).toBe(`${EMAIL} (MCP)`);
    const again = (await call("emitir_certificado", { formacionId: id, valores: { nombre: "Ana Pérez" } })).value as { status: string; certificate: { id: string } };
    expect(again).toMatchObject({ status: "existing", certificate: { id: issued.certificate.id } });

    // Tanda: la vista previa no emite nada.
    const csv = "nombre;email\nLuis Gil;luis@example.com\nAna Pérez;\n;sin-nombre@example.com\n";
    const preview = (await call("previsualizar_csv", { formacionId: id, csv })).value as { counts: Record<string, number> };
    expect(preview.counts).toEqual({ ok: 1, existing: 1, error: 1, issued: 0 });
    expect(await prisma.credential.count()).toBe(1);
    const batch = (await call("emitir_csv", { formacionId: id, csv })).value as { counts: Record<string, number> };
    expect(batch.counts).toEqual({ ok: 0, existing: 1, error: 1, issued: 1 });
    expect(await prisma.credential.count()).toBe(2);

    const found = (await call("buscar_certificados", { consulta: "luis" })).value as { certificados: { id: string; code: string }[] };
    expect(found.certificados).toHaveLength(1);
    const detail = (await call("ver_certificado", { certificadoId: issued.certificate.id })).value as Record<string, unknown>;
    expect(detail).toMatchObject({ estado: "válido", enlaces: { publico: `${PUBLIC_URL}/c/${issued.certificate.code}`, pdfAdmin: expect.stringContaining(ADMIN_HOST) } });
    expect(detail).not.toHaveProperty("credential");
    // Sin pedirlos, ni el email ni los campos privados: van al proveedor del modelo.
    expect(detail).not.toHaveProperty("recipientEmail");
    expect(found.certificados[0]).not.toHaveProperty("recipientEmail");
    const full = (await call("ver_certificado", { certificadoId: issued.certificate.id, incluirPrivados: true })).value as Record<string, unknown>;
    expect(full).toMatchObject({ recipientEmail: "ana@example.com", attendeeValues: { nombre: "Ana Pérez" } });
    const bea = (await call("emitir_certificado", { formacionId: id, valores: { nombre: "Bea Ruiz", dni: "12345678Z" } })).value as { certificate: { id: string } };
    const beaView = (await call("ver_certificado", { certificadoId: bea.certificate.id })).value as { attendeeValues: Record<string, string>; camposPrivadosOmitidos: string[] };
    expect(beaView.attendeeValues).toEqual({ nombre: "Bea Ruiz" });
    expect(beaView.camposPrivadosOmitidos).toEqual(["dni"]);
    expect(JSON.stringify(beaView)).not.toContain("12345678Z");
    expect(((await call("ver_certificado", { certificadoId: bea.certificate.id, incluirPrivados: true })).value as { attendeeValues: Record<string, string> }).attendeeValues.dni).toBe("12345678Z");

    // Ocultar exige motivo y no revoca.
    expect((await call("ocultar_certificado", { certificadoId: issued.certificate.id, oculto: true })).isError).toBe(true);
    expect((await call("ocultar_certificado", { certificadoId: issued.certificate.id, oculto: true, motivo: "Lo pide la asistente." })).isError).toBe(false);
    expect(((await call("ver_certificado", { certificadoId: issued.certificate.id })).value as { estado: string }).estado).toBe("oculto");

    // Revocar con el código de otro certificado: no se revoca nada.
    const other = found.certificados[0]!;
    const wrong = await call("revocar_certificado", { certificadoId: issued.certificate.id, motivo: "Error en el nombre.", confirmarCodigo: other.code });
    expect(wrong.isError).toBe(true);
    expect(wrong.value).toContain("No se ha revocado nada");
    expect(await prisma.credential.count({ where: { revokedAt: { not: null } } })).toBe(0);

    // Con el suyo (como lo escribiría una persona, con guion y en minúsculas), sí.
    const typed = `${issued.certificate.code.slice(0, 5)}-${issued.certificate.code.slice(5)}`.toLowerCase();
    const revoked = (await call("revocar_certificado", { certificadoId: issued.certificate.id, motivo: "Error en el nombre.", confirmarCodigo: typed })).value as { alreadyRevoked: boolean };
    expect(revoked.alreadyRevoked).toBe(false);
    expect(((await call("ver_certificado", { certificadoId: issued.certificate.id })).value as { estado: string }).estado).toBe("revocado");

    // Todo lo que escribe queda a nombre de «<email> (MCP)».
    const log = await prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } });
    expect(log.map((e) => e.action)).toEqual(
      expect.arrayContaining(["achievement.create", "certificate.issue", "certificate.batch", "certificate.hide", "certificate.revoke"]),
    );
    for (const entry of log.filter((e) => e.targetType !== "template_version")) expect(entry.actorEmail, entry.action).toBe(`${EMAIL} (MCP)`);
    const audit = (await call("ver_auditoria", { objetoId: issued.certificate.id })).value as { entradas: { action: string }[] };
    expect(audit.entradas.map((e) => e.action)).toContain("certificate.revoke");
  });

  it("editar solo lo que cambia, y archivar bloquea la emisión", async () => {
    const id = await setup();
    const edited = (await call("editar_formacion", { formacionId: id, horas: 10 })).value as { formacion: { name: string; hours: number; trainingValues: Record<string, string> } };
    expect(edited.formacion).toMatchObject({ name: "IA generativa para pymes", hours: 10 });
    expect(edited.formacion.trainingValues.lugar).toBe("Valencia");

    // Un valor de la formación: los demás se conservan.
    const fecha = (await call("editar_formacion", { formacionId: id, valoresFormacion: { fecha: "12 de enero de 2027" } })).value as { formacion: { trainingValues: Record<string, string> } };
    expect(fecha.formacion.trainingValues).toMatchObject({ fecha: "12 de enero de 2027", lugar: "Valencia" });
    // Y "" deja uno vacío.
    const sinLugar = (await call("editar_formacion", { formacionId: id, valoresFormacion: { lugar: "" } })).value as { formacion: { trainingValues: Record<string, string> } };
    expect(sinLugar.formacion.trainingValues.lugar ?? "").toBe("");
    expect(sinLugar.formacion.trainingValues.fecha).toBe("12 de enero de 2027");

    await call("archivar_formacion", { formacionId: id, archivada: true });
    const blocked = await call("emitir_certificado", { formacionId: id, valores: { nombre: "Ana" } });
    expect(blocked).toMatchObject({ isError: true, value: expect.stringContaining("archivada") });
    expect((await call("listar_formaciones")).value).toEqual({ formaciones: [] });
  });

  it("los errores de datos llegan al agente como error de la herramienta", async () => {
    expect(await call("ver_certificado", { certificadoId: "00000000-0000-4000-8000-000000000000" })).toEqual({ isError: true, value: "Certificado no encontrado." });
    expect((await call("ver_formacion", { formacionId: "no-es-un-uuid" })).isError).toBe(true);
    const id = await setup();
    expect((await call("emitir_certificado", { formacionId: id, valores: {} })).isError).toBe(true);
    expect(await prisma.credential.count()).toBe(0);
  });
});
