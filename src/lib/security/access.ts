import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { getConfig } from "../config";

/**
 * Autenticación del admin con Cloudflare Access.
 *
 * Cloudflare Access pone delante del host de admin un login (PIN por email) y
 * añade a cada petición la cabecera `Cf-Access-Jwt-Assertion`, un JWT firmado
 * por el equipo de Access. La app **no se fía del proxy**: valida ese JWT en
 * cada petición (firma, emisor, audiencia, caducidad y email permitido). Sin
 * token válido, 403, aunque la petición llegue por la red interna.
 */

export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

export interface AccessConfig {
  /** p. ej. popiai.cloudflareaccess.com */
  teamDomain: string;
  audience: string;
  allowedEmails: readonly string[];
}

export type AdminAuthResult =
  | { ok: true; email: string }
  | { ok: false; reason: AdminAuthFailure };

export type AdminAuthFailure =
  | "missing_token"
  | "invalid_token"
  | "expired_token"
  | "email_not_allowed"
  | "access_not_configured"
  | "funnel_not_allowed";

export function normalizeTeamDomain(value: string): string {
  const host = value.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
  return host.includes(".") ? host : `${host}.cloudflareaccess.com`;
}

export type AccessVerifier = (token: string | null | undefined) => Promise<AdminAuthResult>;

/** Crea un verificador de tokens de Access. `keys` se inyecta en los tests. */
export function createAccessVerifier(config: AccessConfig, keys?: JWTVerifyGetKey): AccessVerifier {
  const teamDomain = normalizeTeamDomain(config.teamDomain);
  const issuer = `https://${teamDomain}`;
  // jose cachea las claves públicas del equipo y las renueva cuando rotan.
  const getKey = keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  const allowed = new Set(config.allowedEmails.map((email) => email.toLowerCase()));

  return async (token) => {
    if (!token) return { ok: false, reason: "missing_token" };
    try {
      const { payload } = await jwtVerify(token, getKey, {
        issuer,
        audience: config.audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "email"],
        clockTolerance: 30,
      });
      const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
      if (!email || !allowed.has(email)) return { ok: false, reason: "email_not_allowed" };
      return { ok: true, email };
    } catch (error) {
      if (error instanceof errors.JWTExpired) return { ok: false, reason: "expired_token" };
      return { ok: false, reason: "invalid_token" };
    }
  };
}

let cachedVerifier: { key: string; verifier: AccessVerifier } | undefined;

/** Verificador a partir de la configuración del entorno, o `null` si falta. */
function getAccessVerifier(): AccessVerifier | null {
  const config = getConfig();
  if (!config.CF_ACCESS_TEAM_DOMAIN || !config.CF_ACCESS_AUD) return null;
  const key = [config.CF_ACCESS_TEAM_DOMAIN, config.CF_ACCESS_AUD, ...config.ADMIN_EMAILS].join("|");
  if (cachedVerifier?.key !== key) {
    cachedVerifier = {
      key,
      verifier: createAccessVerifier({
        teamDomain: config.CF_ACCESS_TEAM_DOMAIN,
        audience: config.CF_ACCESS_AUD,
        allowedEmails: config.ADMIN_EMAILS,
      }),
    };
  }
  return cachedVerifier.verifier;
}

/** El host de la petición, sin fiarse de cabeceras X-Forwarded-*. */
export function requestHost(headers: Headers): string {
  return (headers.get("host") ?? "").trim().toLowerCase();
}

export function isAdminHost(host: string): boolean {
  const adminHost = getConfig().ADMIN_HOST?.trim().toLowerCase();
  return Boolean(adminHost) && host === adminHost;
}

/**
 * Autentica una petición al admin: tiene que llegar al host de admin y traer
 * una identidad válida con un email permitido: el JWT de Cloudflare Access o,
 * con `ADMIN_AUTH=tailscale`, la de Tailscale. Falla cerrado: si Access no
 * está configurado, nadie entra.
 */
export async function authenticateAdmin(headers: Headers): Promise<AdminAuthResult> {
  if (!isAdminHost(requestHost(headers))) return { ok: false, reason: "invalid_token" };

  const config = getConfig();
  if (process.env.NODE_ENV === "development" && config.DEV_ADMIN_EMAIL) {
    return { ok: true, email: config.DEV_ADMIN_EMAIL.toLowerCase() };
  }

  if (config.ADMIN_AUTH === "tailscale") return tailscaleIdentity(headers, config.ADMIN_EMAILS);

  const verifier = getAccessVerifier();
  if (!verifier) return { ok: false, reason: "access_not_configured" };
  return verifier(headers.get(ACCESS_JWT_HEADER));
}

export const TAILSCALE_LOGIN_HEADER = "tailscale-user-login";
const TAILSCALE_FUNNEL_HEADER = "tailscale-funnel-request";

/**
 * Identidad de Tailscale, puesta por `tailscale serve` (ipn/ipnlocal/serve.go):
 * borra las cabeceras `Tailscale-User-*` que mande el cliente (también con `_`)
 * y solo pone `Tailscale-User-Login` si quien conecta es una persona del
 * tailnet, nunca un nodo con tag ni el tráfico de Funnel (a ese le pone
 * `Tailscale-Funnel-Request`, que aquí se rechaza por si alguien activa Funnel).
 *
 * La cabecera solo es de fiar si nadie más puede hablar con la app: en este
 * modo escucha en 127.0.0.2, dentro del mismo contenedor que `tailscaled`
 * (no en 127.0.0.1: tailscaled en modo usuario reenvía ahí lo que llega por el tailnet).
 */
export function tailscaleIdentity(headers: Headers, allowedEmails: readonly string[]): AdminAuthResult {
  if (headers.has(TAILSCALE_FUNNEL_HEADER)) return { ok: false, reason: "funnel_not_allowed" };
  const login = (headers.get(TAILSCALE_LOGIN_HEADER) ?? "").trim().toLowerCase();
  if (!login) return { ok: false, reason: "missing_token" };
  // Un valor no ASCII llega codificado (RFC 2047, «=?utf-8?q?…»): no es un email que podamos comparar.
  if (!/^[^\s@=?]+@[^\s@]+\.[^\s@]+$/.test(login)) return { ok: false, reason: "invalid_token" };
  const allowed = new Set(allowedEmails.map((email) => email.toLowerCase()));
  return allowed.has(login) ? { ok: true, email: login } : { ok: false, reason: "email_not_allowed" };
}

export class AdminAuthError extends Error {
  constructor(readonly reason: AdminAuthFailure) {
    super(`Acceso al admin denegado: ${reason}`);
    this.name = "AdminAuthError";
  }
}

/** Para los handlers del admin: devuelve el email o lanza `AdminAuthError`. */
export async function requireAdmin(request: Request): Promise<{ email: string }> {
  const result = await authenticateAdmin(request.headers);
  if (!result.ok) throw new AdminAuthError(result.reason);
  return { email: result.email };
}

/** Respuesta estándar de acceso denegado. */
export function forbidden(): Response {
  return Response.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Protección contra CSRF en las peticiones que escriben. La cookie de Cloudflare
 * Access viaja en cualquier petición al host del admin, también en las que lanza
 * otra web abierta en el mismo navegador (un `fetch` con `mode: "no-cors"` y un
 * cuerpo `text/plain` no necesita preflight). Así que, además del JWT, la
 * petición tiene que venir del propio admin: `Sec-Fetch-Site: same-origin` si el
 * navegador lo manda, y `Origin` igual al host del admin. Sin ninguna de las
 * dos cabeceras, se rechaza: el admin solo se usa desde el navegador.
 */
export function isSameOriginWrite(request: Request): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return true;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null || origin === "null") return false;
  try {
    return new URL(origin).host.toLowerCase() === requestHost(request.headers) && isAdminHost(new URL(origin).host.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Escritura de un cliente que no es un navegador (el MCP del admin): sin `Origin`
 * ni `Sec-Fetch-Site`, y con el cuerpo en `application/json`.
 *
 * No abre la puerta al CSRF: un navegador siempre manda `Origin` en un POST a
 * otro origen, y un `application/json` a otro origen necesita preflight, que el
 * admin no contesta con CORS, así que el navegador no llega a mandarlo. Si la
 * petición sí trae `Origin` (o `Sec-Fetch-Site`), se exige lo mismo que al resto
 * del admin: que venga del propio admin (el MCP lo pide para evitar el DNS rebinding).
 */
export function isNonBrowserJsonWrite(request: Request): boolean {
  if (isSameOriginWrite(request)) return true;
  if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) return false;
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return type === "application/json";
}

/**
 * Envuelve un handler del admin: comprueba la autenticación y el origen antes de
 * ejecutarlo. `clients: "non-browser"` acepta además escrituras JSON de clientes
 * que no son navegadores (ver `isNonBrowserJsonWrite`); solo para el MCP.
 */
export function adminHandler<C>(
  handler: (request: Request, context: C, admin: { email: string }) => Promise<Response>,
  options: { clients?: "browser" | "non-browser" } = {},
): (request: Request, context: C) => Promise<Response> {
  const originOk = options.clients === "non-browser" ? isNonBrowserJsonWrite : isSameOriginWrite;
  return async (request, context) => {
    if (!originOk(request)) return forbidden();
    let admin: { email: string };
    try {
      admin = await requireAdmin(request);
    } catch (error) {
      if (error instanceof AdminAuthError) return forbidden();
      throw error;
    }
    return handler(request, context, admin);
  };
}
