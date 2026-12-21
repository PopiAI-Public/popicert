/**
 * Servidor MCP mínimo: solo herramientas, sin estado y sin SSE, sobre el
 * transporte «Streamable HTTP» (cada POST lleva un mensaje JSON-RPC y la
 * respuesta va en JSON). https://modelcontextprotocol.io/specification
 *
 * Está escrito a mano en vez de con `@modelcontextprotocol/sdk` porque el SDK
 * trae express, hono, cross-spawn y una docena de dependencias más al
 * contenedor que tiene la clave de firma, y para esto bastan cuatro métodos.
 */
import { z } from "zod";

/**
 * Versiones del protocolo que entiende el servidor, la más reciente primero.
 * No está 2025-03-26: exige aceptar lotes JSON-RPC, y aquí no se aceptan.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"] as const;

/** Lo más grande que se acepta en una petición: un CSV de 1 MB en JSON, con margen. */
export const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

export const JSONRPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Un error que el agente tiene que ver (datos que no valen, algo que no existe): no es un fallo del servidor. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface Tool<Ctx> {
  name: string;
  title: string;
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  annotations: ToolAnnotations;
  run: (args: never, ctx: Ctx) => Promise<unknown>;
}

export interface ToolDefinition<Ctx, S extends z.ZodType<Record<string, unknown>>> {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  run: (args: z.output<S>, ctx: Ctx) => Promise<unknown>;
}

/**
 * Define una herramienta con los tipos de su entrada: `run` recibe los
 * argumentos ya validados por `input`.
 */
export function toolFactory<Ctx>() {
  return <S extends z.ZodType<Record<string, unknown>>>(tool: ToolDefinition<Ctx, S>): Tool<Ctx> => tool as unknown as Tool<Ctx>;
}

export interface ServerInfo {
  name: string;
  title: string;
  version: string;
  instructions: string;
}

export interface McpServer<Ctx> {
  info: ServerInfo;
  tools: readonly Tool<Ctx>[];
  /** Traduce los errores conocidos de la app a `ToolError`; el resto sigue hacia arriba. */
  toolError: (error: unknown) => ToolError | null;
}

type JsonRpcId = string | number;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export type McpReply = { status: 200; body: unknown } | { status: 202 } | { status: 400; body: unknown };

/**
 * Lee el cuerpo de la petición sin pasar de `max` bytes, aunque no traiga
 * `Content-Length` (cuerpo por trozos). `null` si pasa del límite.
 */
export async function readBodyLimited(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const rpcError = (id: JsonRpcId | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });

function isRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.jsonrpc !== "2.0" || typeof v.method !== "string") return false;
  if ("id" in v && typeof v.id !== "string" && typeof v.id !== "number") return false;
  if ("params" in v && v.params !== undefined && (typeof v.params !== "object" || v.params === null || Array.isArray(v.params))) return false;
  return true;
}

/** Esquema JSON de la entrada de una herramienta, tal como lo manda el agente. */
export function inputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/** Lista de herramientas para `tools/list`. Se calcula una vez. */
export function describeTools<Ctx>(tools: readonly Tool<Ctx>[]) {
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: inputJsonSchema(tool.input),
    annotations: { title: tool.title, ...tool.annotations },
  }));
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join("; ");
}

const textResult = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  isError,
});

/**
 * Atiende un mensaje JSON-RPC ya parseado. Las notificaciones y respuestas
 * (sin `id`) se aceptan con 202 y sin cuerpo; las peticiones, con 200 y la
 * respuesta JSON-RPC.
 */
export async function handleMcpMessage<Ctx>(server: McpServer<Ctx>, message: unknown, ctx: Ctx): Promise<McpReply> {
  if (Array.isArray(message)) {
    return { status: 400, body: rpcError(null, JSONRPC_ERRORS.invalidRequest, "No se admiten lotes: un mensaje JSON-RPC por petición.") };
  }
  // Respuestas del cliente a algo que el servidor nunca pregunta: se ignoran.
  if (typeof message === "object" && message !== null && !("method" in message) && ("result" in message || "error" in message)) {
    return { status: 202 };
  }
  if (!isRequest(message)) return { status: 400, body: rpcError(null, JSONRPC_ERRORS.invalidRequest, "No es un mensaje JSON-RPC 2.0 válido.") };
  if (message.id === undefined) return { status: 202 }; // Notificación (initialized, cancelled…): nada que contestar.

  const { id, method, params = {} } = message;
  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        status: 200,
        body: rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.info.name, title: server.info.title, version: server.info.version },
          instructions: server.info.instructions,
        }),
      };
    }
    case "ping":
      return { status: 200, body: rpcResult(id, {}) };
    case "tools/list":
      return { status: 200, body: rpcResult(id, { tools: describeTools(server.tools) }) };
    case "tools/call": {
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) return { status: 200, body: rpcError(id, JSONRPC_ERRORS.invalidParams, `No existe la herramienta «${String(params.name)}».`) };
      const parsed = tool.input.safeParse(params.arguments ?? {});
      // Datos que no valen: es un error de la herramienta, para que el agente lo vea y corrija.
      if (!parsed.success) return { status: 200, body: rpcResult(id, textResult(`Datos no válidos: ${zodMessage(parsed.error)}`, true)) };
      try {
        const value = await tool.run(parsed.data as never, ctx);
        return { status: 200, body: rpcResult(id, textResult(value)) };
      } catch (error) {
        const known = error instanceof ToolError ? error : server.toolError(error);
        if (known) return { status: 200, body: rpcResult(id, textResult(known.message, true)) };
        // Un fallo del servidor (la base de datos caída…): al log, y al agente un error JSON-RPC sin detalles.
        console.error(`MCP: fallo en la herramienta ${tool.name}`, error);
        return { status: 200, body: rpcError(id, JSONRPC_ERRORS.internal, "Error interno del servidor.") };
      }
    }
    default:
      return { status: 200, body: rpcError(id, JSONRPC_ERRORS.methodNotFound, `Método no soportado: ${method}.`) };
  }
}
