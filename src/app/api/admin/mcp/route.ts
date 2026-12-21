import { getPrisma } from "@/lib/db";
import { issueContext, json } from "@/lib/issuance/http";
import { handleMcpMessage, JSONRPC_ERRORS, MAX_MCP_BODY_BYTES, readBodyLimited, SUPPORTED_PROTOCOL_VERSIONS } from "@/lib/mcp/protocol";
import { mcpActor, popicertMcp, type McpContext } from "@/lib/mcp/tools";
import { adminHandler } from "@/lib/security/access";

export const dynamic = "force-dynamic";

const rpcError = (code: number, message: string, status = 400) => json({ jsonrpc: "2.0", id: null, error: { code, message } }, status);

/**
 * MCP del admin (transporte Streamable HTTP, sin estado y sin SSE): un mensaje
 * JSON-RPC por POST. Misma autenticación que el resto del admin; como lo usa un
 * agente y no un navegador, acepta escrituras sin `Origin` si son JSON (ver
 * `isNonBrowserJsonWrite` y docs/mcp.md).
 */
export const POST = adminHandler(
  async (request, _context, admin) => {
    const version = request.headers.get("mcp-protocol-version");
    if (version && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      return rpcError(JSONRPC_ERRORS.invalidRequest, `Versión del protocolo MCP no soportada: ${version}.`);
    }
    const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") return rpcError(JSONRPC_ERRORS.invalidRequest, "El cuerpo tiene que ser JSON (Content-Type: application/json).", 415);
    const length = Number(request.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_MCP_BODY_BYTES) return rpcError(JSONRPC_ERRORS.invalidRequest, "La petición es demasiado grande.", 413);
    const text = await readBodyLimited(request, MAX_MCP_BODY_BYTES);
    if (text === null) return rpcError(JSONRPC_ERRORS.invalidRequest, "La petición es demasiado grande.", 413);

    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return rpcError(JSONRPC_ERRORS.parse, "El cuerpo no es JSON válido.");
    }

    const ctx: McpContext = {
      // Solo se conecta a la base de datos si la herramienta la usa (initialize y tools/list, no).
      get prisma() {
        return getPrisma();
      },
      email: admin.email,
      issue: () => issueContext(mcpActor(admin.email)),
    };
    const reply = await handleMcpMessage(popicertMcp, message, ctx);
    if (reply.status === 202) return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
    return json(reply.body, reply.status);
  },
  { clients: "non-browser" },
);

/** Sin SSE: el servidor nunca manda nada por su cuenta. */
export const GET = adminHandler(async () => new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }));
