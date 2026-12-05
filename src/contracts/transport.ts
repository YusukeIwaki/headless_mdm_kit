// Frozen contract (ARCHITECTURE §5.1, §11, §12).
import type { CheckInMessage, CheckInResponse, ConnectReport, MdmCommand } from "./mdm.ts";

export interface MdmTransport {
  checkIn(msg: CheckInMessage): Promise<CheckInResponse>;
  /** PUT report to ServerURL; empty body / no command -> null */
  connect(report: ConnectReport): Promise<{ status: number; command: MdmCommand | null }>;
}

export interface IdentityMaterial {
  identityUuid: string;
  privateKeyPem: string;
  publicKeyPem: string;
  /** DER certificate bytes when a real SCEP/ACME/PKCS#12 flow provided one */
  certificateDerB64?: string;
  simulated: boolean;
}

/** Extension point: real SCEP/ACME clients implement this later (keychain/). */
export interface IdentityProvider {
  obtainIdentity(payload: Record<string, unknown>, deviceUdid: string): Promise<IdentityMaterial>;
}
