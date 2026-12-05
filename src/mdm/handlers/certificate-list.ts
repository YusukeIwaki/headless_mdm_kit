import type { CommandHandler } from "./types.ts";

// CertificateList (B-CMD-03): items {CommonName, IsIdentity, Data} per
// certificate.list.yaml. Sources: the simulated identity plus certificate
// payloads of installed profiles. Data is the stored key/cert material —
// simulated identities carry PEM bytes, not DER (ARCH U-04 spike pending).
const CERT_PAYLOAD_TYPES = new Set([
  "com.apple.security.root", "com.apple.security.pem", "com.apple.security.pkcs1",
  "com.apple.security.pkcs12", "com.apple.security.scep", "com.apple.security.acme",
]);

export const handler: CommandHandler = async (ctx, cmd) => {
  const s = ctx.snap;
  const out: Array<Record<string, unknown>> = [];
  if (s.keychain.identityUuid) {
    out.push({
      CommonName: `Simulated Identity ${s.keychain.identityUuid.slice(0, 8)}`,
      IsIdentity: true,
      Data: Buffer.from(s.keychain.publicKeyPem ?? "", "utf8"),
    });
  }
  for (const p of s.profiles) {
    if (cmd.ManagedOnly && p.source !== "mdm") continue;
    for (const pl of p.payloads) {
      if (!CERT_PAYLOAD_TYPES.has(pl.type)) continue;
      if (pl.uuid && pl.uuid === s.keychain.identityUuid) continue; // already listed as identity
      out.push({
        CommonName: String(pl.summary.PayloadCertificateFileName ?? pl.summary.Name ?? pl.type),
        IsIdentity: pl.type.endsWith("pkcs12") || pl.type.endsWith("scep") || pl.type.endsWith("acme"),
        Data: Buffer.from(String(pl.summary.PayloadContent ?? ""), "utf8"),
      });
    }
  }
  return { CertificateList: out };
};
