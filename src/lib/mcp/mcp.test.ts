// MCP del admin: el protocolo y la ruta, sin base de datos (lo que toca datos está en tests/mcp.integration.test.ts).
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resetConfigCache } from "@/lib/config";
import { isNonBrowserJsonWrite } from "@/lib/security/access";
import { handleMcpMessage, JSONRPC_ERRORS, toolFactory, ToolError, type McpServer } from "./protocol";
import { popicertMcp } from "./tools";

type Ctx = { calls: string[] };
const tool = toolFactory<Ctx>();

class AppError extends Error {}

const server: McpServer<Ctx> = {
  info: { name: "prueba", title: "Prueba", version: "1.0.0", instructions: "Instrucciones." },
  tools: [
    tool({
      name: "saludar",
      title: "Saludar",
      description: "Saluda.",
      input: z.object({ nombre: z.string().min(1) }),
      annotations: { readOnlyHint: true },
      run: async (args, ctx) => {
        ctx.calls.push(args.nombre);
        return { hola: args.nombre };
      },
    }),
    tool({
      name: "fallar",
      title: "Fallar",
      description: "Falla.",
      input: z.object({ como: z.enum(["tool", "app", "bug"]) }),
      annotations: {},
      run: async (args) => {
        if (args.como === "tool") throw new ToolError("No se puede.");
        if (args.como === "app") throw new AppError("Error conocido de la app.");
        throw new Error("bug");
      },
    }),
  ],
  toolError: (error) => (error instanceof AppError ? new ToolError(error.message) : null),
};

const call = (message: unknown, ctx: Ctx = { calls: [] }) => handleMcpMessage(server, message, ctx);
const rpc = (method: string, params?: Record<string, unknown>, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

describe("protocolo MCP", () => {
  it("initialize: negocia la versión, anuncia solo herramientas y da las instrucciones", async () => {
    const reply = await call(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
    expect(reply).toMatchObject({
      status: 200,
      body: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "prueba" }, instructions: "Instrucciones." } },
    });
    // Las que no entiende (2025-03-26 exige lotes), la más reciente.
    for (const version of ["1999-01-01", "2025-03-26"]) {
      expect(await call(rpc("initialize", { protocolVersion: version }))).toMatchObject({ body: { result: { protocolVersion: "2025-11-25" } } });
    }
  });

  it("las notificaciones y las respuestas del cliente: 202 sin cuerpo", async () => {
    expect(await call({ jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({ status: 202 });
    expect(await call({ jsonrpc: "2.0", id: 9, result: {} })).toEqual({ status: 202 });
  });

  it("ping y métodos desconocidos", async () => {
    expect(await call(rpc("ping"))).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 1, result: {} } });
    expect(await call(rpc("resources/list"))).toMatchObject({ body: { error: { code: JSONRPC_ERRORS.methodNotFound } } });
  });

  it("rechaza lo que no es JSON-RPC 2.0 y los lotes", async () => {
    for (const bad of [null, 3, "x", {}, { jsonrpc: "1.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: {}, method: "ping" }, { jsonrpc: "2.0", id: 1, method: "ping", params: [1] }]) {
      expect(await call(bad), JSON.stringify(bad)).toMatchObject({ status: 400, body: { error: { code: JSONRPC_ERRORS.invalidRequest } } });
    }
    expect(await call([rpc("ping")])).toMatchObject({ status: 400 });
  });

  it("tools/list: nombre, descripción, esquema JSON de la entrada y anotaciones", async () => {
    const reply = (await call(rpc("tools/list"))) as { body: { result: { tools: Record<string, unknown>[] } } };
    const [saludar] = reply.body.result.tools;
    expect(saludar).toMatchObject({
      name: "saludar",
      inputSchema: { type: "object", properties: { nombre: { type: "string", minLength: 1 } }, required: ["nombre"] },
      annotations: { title: "Saludar", readOnlyHint: true },
    });
    expect(saludar!.inputSchema).not.toHaveProperty("$schema");
  });

  it("tools/call: valida la entrada antes de ejecutar y devuelve el resultado como texto JSON", async () => {
    const ctx = { calls: [] as string[] };
    const ok = await call(rpc("tools/call", { name: "saludar", arguments: { nombre: "Ana" } }), ctx);
    expect(ok).toMatchObject({ status: 200, body: { result: { isError: false, content: [{ type: "text" }] } } });
    expect(JSON.parse((ok as { body: { result: { content: { text: string }[] } } }).body.result.content[0]!.text)).toEqual({ hola: "Ana" });

    const invalid = await call(rpc("tools/call", { name: "saludar", arguments: { nombre: "" } }), ctx);
    expect(invalid).toMatchObject({ body: { result: { isError: true, content: [{ text: expect.stringContaining("nombre") }] } } });
    expect(ctx.calls).toEqual(["Ana"]);

    expect(await call(rpc("tools/call", { name: "borrar_todo" }))).toMatchObject({ body: { error: { code: JSONRPC_ERRORS.invalidParams } } });
  });

  it("los errores conocidos llegan al agente como error de la herramienta; los demás, como error interno sin detalles", async () => {
    expect(await call(rpc("tools/call", { name: "fallar", arguments: { como: "tool" } }))).toMatchObject({ body: { result: { isError: true, content: [{ text: "No se puede." }] } } });
    expect(await call(rpc("tools/call", { name: "fallar", arguments: { como: "app" } }))).toMatchObject({ body: { result: { isError: true, content: [{ text: "Error conocido de la app." }] } } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bug = await call(rpc("tools/call", { name: "fallar", arguments: { como: "bug" } }));
    expect(bug).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: JSONRPC_ERRORS.internal, message: "Error interno del servidor." } } });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe("herramientas de PopiCert", () => {
  const tools = Object.fromEntries(popicertMcp.tools.map((t) => [t.name, t]));

  it("todas tienen un esquema de entrada que se puede describir", async () => {
    const reply = (await handleMcpMessage(popicertMcp, rpc("tools/list"), {} as never)) as { body: { result: { tools: { name: string; inputSchema: { type: string } }[] } } };
    expect(reply.body.result.tools.map((t) => t.name).sort()).toEqual(Object.keys(tools).sort());
    for (const t of reply.body.result.tools) expect(t.inputSchema.type, t.name).toBe("object");
  });

  it("las de consulta se marcan de solo lectura, y revocar como destructiva", () => {
    for (const name of ["listar_formaciones", "ver_formacion", "listar_plantillas", "buscar_certificados", "ver_certificado", "ver_auditoria", "previsualizar_csv"]) {
      expect(tools[name]!.annotations.readOnlyHint, name).toBe(true);
    }
    for (const name of ["crear_formacion", "editar_formacion", "archivar_formacion", "emitir_certificado", "emitir_csv", "ocultar_certificado", "revocar_certificado"]) {
      expect(tools[name]!.annotations.readOnlyHint, name).toBe(false);
    }
    expect(tools.revocar_certificado!.annotations.destructiveHint).toBe(true);
    expect(tools.revocar_certificado!.input.safeParse({ certificadoId: "00000000-0000-4000-8000-000000000000", motivo: "x" }).success).toBe(false);
  });
});

describe("ruta /api/admin/mcp (admin con Tailscale)", async () => {
  const ADMIN = "popicert-admin.example.ts.net";
  const saved = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, { PUBLIC_URL: "https://cert.popiai.es", ADMIN_HOST: ADMIN, ADMIN_AUTH: "tailscale", ADMIN_EMAILS: "luismi@popiai.es" });
    delete process.env.DATABASE_URL;
    resetConfigCache();
  });
  afterAll(() => {
    process.env = saved;
    resetConfigCache();
  });
  const route = await import("@/app/api/admin/mcp/route");

  const post = (body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    return new Request(`https://${ADMIN}/api/admin/mcp`, {
      method: "POST",
      body: text,
      headers: { host: ADMIN, "content-type": "application/json", accept: "application/json, text/event-stream", "tailscale-user-login": "luismi@popiai.es", ...headers },
    });
  };

  it("un agente (sin Origin) inicializa y lista las herramientas sin tocar la base de datos", async () => {
    const init = await route.POST(post(rpc("initialize", { protocolVersion: "2025-06-18" })), undefined);
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ result: { serverInfo: { name: "popicert-admin" } } });
    const list = await route.POST(post(rpc("tools/list"), { "mcp-protocol-version": "2025-06-18" }), undefined);
    expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools.length).toBe(popicertMcp.tools.length);
    const notification = await route.POST(post({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
    expect(notification.status).toBe(202);
  });

  it("sin identidad de Tailscale, con otro email o en otro host: 403", async () => {
    expect((await route.POST(post(rpc("tools/list"), { "tailscale-user-login": "" }), undefined)).status).toBe(403);
    expect((await route.POST(post(rpc("tools/list"), { "tailscale-user-login": "intruso@example.com" }), undefined)).status).toBe(403);
    expect((await route.POST(post(rpc("tools/list"), { host: "cert.popiai.es" }), undefined)).status).toBe(403);
    expect((await route.POST(post(rpc("tools/list"), { "tailscale-funnel-request": "?1" }), undefined)).status).toBe(403);
  });

  it("CSRF y DNS rebinding: un navegador desde otra web no puede usarlo", async () => {
    const attempts: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "null" },
      { origin: `http://${ADMIN}.evil.example` },
    ];
    for (const headers of attempts) {
      expect((await route.POST(post(rpc("tools/list"), headers), undefined)).status, JSON.stringify(headers)).toBe(403);
    }
    // Un formulario o un fetch sin preflight solo puede mandar text/plain: tampoco.
    expect((await route.POST(post(rpc("tools/list"), { "content-type": "text/plain" }), undefined)).status).toBe(403);
    // Desde el propio admin, sí.
    expect((await route.POST(post(rpc("tools/list"), { origin: `https://${ADMIN}`, "sec-fetch-site": "same-origin" }), undefined)).status).toBe(200);
  });

  it("isNonBrowserJsonWrite: solo JSON y sin cabeceras de navegador", () => {
    const req = (headers: Record<string, string>) => new Request(`https://${ADMIN}/api/admin/mcp`, { method: "POST", headers: { host: ADMIN, ...headers } });
    expect(isNonBrowserJsonWrite(req({ "content-type": "application/json; charset=utf-8" }))).toBe(true);
    expect(isNonBrowserJsonWrite(req({ "content-type": "application/x-www-form-urlencoded" }))).toBe(false);
    expect(isNonBrowserJsonWrite(req({}))).toBe(false);
  });

  it("una petición demasiado grande, aunque no diga su tamaño (por trozos): 413 sin leerla entera", async () => {
    const big = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Hasta 10 MB, mucho más que el límite de 2 MB.
        if (sent > 10 * 1024 * 1024) return controller.close();
        sent += big.byteLength;
        controller.enqueue(big);
      },
    });
    const request = new Request(`https://${ADMIN}/api/admin/mcp`, {
      method: "POST",
      body,
      duplex: "half",
      headers: { host: ADMIN, "content-type": "application/json", "tailscale-user-login": "luismi@popiai.es" },
    } as RequestInit);
    expect((await route.POST(request, undefined)).status).toBe(413);
    expect(sent).toBeLessThan(3 * 1024 * 1024);
  });

  it("errores del transporte: JSON roto, versión desconocida, sin SSE", async () => {
    const broken = new Request(`https://${ADMIN}/api/admin/mcp`, {
      method: "POST",
      body: "{",
      headers: { host: ADMIN, "content-type": "application/json", "tailscale-user-login": "luismi@popiai.es" },
    });
    expect(await (await route.POST(broken, undefined)).json()).toMatchObject({ error: { code: JSONRPC_ERRORS.parse } });
    expect((await route.POST(post(rpc("ping"), { "mcp-protocol-version": "1999-01-01" }), undefined)).status).toBe(400);
    const get = new Request(`https://${ADMIN}/api/admin/mcp`, { headers: { host: ADMIN, "tailscale-user-login": "luismi@popiai.es" } });
    expect((await route.GET(get, undefined)).status).toBe(405);
  });
});
