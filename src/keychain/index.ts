// Keychain (ARCHITECTURE §4, §12 keychain/). Skeleton: generates a local RSA
// key pair as the device identity. Real SCEP/ACME clients plug in through
// IdentityProvider (contracts/transport.ts) — that spike is ARCH U-04 / ISSUES I-13.
// NOTE (U-10): private keys are stored in plaintext in the device snapshot; this
// is a local simulator, do not reuse keys outside it.
import { generateKeyPairSync } from "node:crypto";
import type { IdentityMaterial, IdentityProvider } from "../contracts/transport.ts";

export function generateLocalIdentity(identityUuid: string): IdentityMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    identityUuid,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    simulated: true,
  };
}

/** Simulated SCEP/ACME/PKCS#12: records intent, issues a local identity instead. */
export class SimulatedIdentityProvider implements IdentityProvider {
  async obtainIdentity(payload: Record<string, unknown>, _deviceUdid?: string): Promise<IdentityMaterial> {
    const uuid = (payload.PayloadUUID as string) ?? crypto.randomUUID().toUpperCase();
    return generateLocalIdentity(uuid);
  }
}
