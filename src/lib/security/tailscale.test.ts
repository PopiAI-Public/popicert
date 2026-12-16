// Admin con identidad de Tailscale (ADMIN_AUTH=tailscale) y contenedor público que solo verifica.
import { afterEach, describe, expect, it } from "vitest";
import { resetConfigCache } from "@/lib/config";
import { buildOpenBadgeCredential } from "@/lib/ob/credential";
import { createIssuerContext, VerifyOnlyError } from "@/lib/ob/issuer";
import { signCredential } from "@/lib/ob/sign";
import { sampleCredentialInput, TEST_PUBLIC_URL, TEST_SEED_A, testIssuerContext } from "@/lib/ob/testing";
import { verifyCredential } from "@/lib/ob/verify";
import { authenticateAdmin, isSameOriginWrite, tailscaleIdentity } from "./access";

const ALLOWED = ["luismi@popiai.es", "fran@popiai.es"];
const h = (headers: Record<string, string>) => new Headers(headers);

describe("identidad de Tailscale", () => {
  it("acepta a una persona del tailnet con un email permitido, sin distinguir mayúsculas", () => {
    expect(tailscaleIdentity(h({ "Tailscale-User-Login": "Luismi@PopiAI.es" }), ALLOWED)).toEqual({ ok: true, email: "luismi@popiai.es" });
  });

  it("sin cabecera (un nodo con tag, o alguien que no pasa por tailscale serve): rechazado", () => {
    expect(tailscaleIdentity(h({}), ALLOWED)).toEqual({ ok: false, reason: "missing_token" });
    expect(tailscaleIdentity(h({ "Tailscale-User-Login": "  " }), ALLOWED)).toEqual({ ok: false, reason: "missing_token" });
  });

  it("un email que no está en ADMIN_EMAILS: rechazado", () => {
    expect(tailscaleIdentity(h({ "Tailscale-User-Login": "otra@example.com" }), ALLOWED)).toEqual({ ok: false, reason: "email_not_allowed" });
  });

  it("tráfico de Funnel (internet): rechazado aunque traiga un login", () => {
    expect(tailscaleIdentity(h({ "Tailscale-Funnel-Request": "?1", "Tailscale-User-Login": "luismi@popiai.es" }), ALLOWED)).toEqual({
      ok: false,
      reason: "funnel_not_allowed",
    });
  });

  it("valores raros: codificados (RFC 2047), sin @ o con espacios", () => {
    for (const login of ["=?utf-8?q?luismi@popiai.es?=", "luismi", "luis mi@popiai.es", "luismi@popiai"]) {
      expect(tailscaleIdentity(h({ "Tailscale-User-Login": login }), ALLOWED).ok, login).toBe(false);
    }
  });
});

describe("authenticateAdmin con ADMIN_AUTH=tailscale", () => {
  const ADMIN = "popicert-admin.tail1234.ts.net";
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    resetConfigCache();
  });

  function configure(extra: Record<string, string> = {}) {
    Object.assign(process.env, {
      PUBLIC_URL: TEST_PUBLIC_URL,
      ADMIN_HOST: ADMIN,
      ADMIN_AUTH: "tailscale",
      ADMIN_EMAILS: ALLOWED.join(","),
      ...extra,
    });
    // Sin Cloudflare Access: en modo tailscale no hace falta.
    delete process.env.CF_ACCESS_TEAM_DOMAIN;
    delete process.env.CF_ACCESS_AUD;
    resetConfigCache();
  }

  it("entra con la cabecera de Tailscale en el host del admin, sin Cloudflare Access configurado", async () => {
    configure();
    expect(await authenticateAdmin(h({ host: ADMIN, "tailscale-user-login": "fran@popiai.es" }))).toEqual({ ok: true, email: "fran@popiai.es" });
  });

  it("la cabecera no sirve en otro host (el público)", async () => {
    configure();
    expect((await authenticateAdmin(h({ host: "certificados.popiai.es", "tailscale-user-login": "fran@popiai.es" }))).ok).toBe(false);
  });

  it("un JWT de Access no sirve en modo tailscale, ni al revés", async () => {
    configure();
    expect((await authenticateAdmin(h({ host: ADMIN, "cf-access-jwt-assertion": "x.y.z" }))).ok).toBe(false);
    configure({ ADMIN_AUTH: "cloudflare-access" });
    expect((await authenticateAdmin(h({ host: ADMIN, "tailscale-user-login": "fran@popiai.es" }))).ok).toBe(false);
  });

  it("la protección CSRF funciona igual con el host de Tailscale", () => {
    configure();
    const post = (origin: string) => new Request(`https://${ADMIN}/api/admin/formaciones`, { method: "POST", headers: { host: ADMIN, origin, "sec-fetch-site": "same-origin" } });
    expect(isSameOriginWrite(post(`https://${ADMIN}`))).toBe(true);
    expect(isSameOriginWrite(post("https://evil.example"))).toBe(false);
  });
});

describe("contenedor que solo verifica (POPICERT_PUBLIC_KEY)", () => {
  it("publica el mismo documento DID que con la semilla, verifica, pero no puede firmar", async () => {
    const signer = await testIssuerContext();
    const verifier = await createIssuerContext({
      publicUrl: TEST_PUBLIC_URL,
      activePublicKey: signer.keyRing.active.publicKeyMultibase,
      profile: { name: "PopiAI" },
    });
    expect(verifier.didDocument).toEqual(signer.didDocument);

    const signed = await signCredential({ credential: buildOpenBadgeCredential(sampleCredentialInput(signer)), keyRing: signer.keyRing, documentLoader: signer.documentLoader });
    const report = await verifyCredential({ credential: signed, documentLoader: verifier.documentLoader, expectedIssuer: verifier.did });
    expect(report.verified).toBe(true);

    await expect(
      signCredential({ credential: buildOpenBadgeCredential(sampleCredentialInput(verifier)), keyRing: verifier.keyRing, documentLoader: verifier.documentLoader }),
    ).rejects.toBeInstanceOf(VerifyOnlyError);
  });

  it("si se dan las dos, tienen que corresponder", async () => {
    await expect(
      createIssuerContext({ publicUrl: TEST_PUBLIC_URL, signingKeySeed: TEST_SEED_A, activePublicKey: "z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", profile: { name: "PopiAI" } }),
    ).rejects.toThrow(/no corresponde/);
    await expect(createIssuerContext({ publicUrl: TEST_PUBLIC_URL, activePublicKey: "no-es-una-clave", profile: { name: "PopiAI" } })).rejects.toThrow(/no válida/);
  });
});
