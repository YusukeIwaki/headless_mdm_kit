// Shared handler helpers: status builders and sim-state stored in os.extra
// (contracts are frozen; extra is the documented extension point).
import type { DeviceSnapshot } from "../../contracts/device.ts";
import { errorChain, type ConnectReport } from "../../contracts/mdm.ts";

export const MDM_DOMAIN = "MCMDMErrorDomain";
export const SIM_DOMAIN = "SimMDMErrorDomain"; // BEHAVIOR B-ERR-04

/** Status=Error with ErrorChain (B-ERR-01). */
export function cmdError(code: number, description: string, domain = MDM_DOMAIN): Partial<ConnectReport> {
  return { Status: "Error", ErrorChain: errorChain(code, domain, description) };
}

/** Missing/mistyped required keys are CommandFormatError, not Error (B-ERR-02). */
export function formatError(description: string): Partial<ConnectReport> {
  return { Status: "CommandFormatError", ErrorChain: errorChain(12000, MDM_DOMAIN, description) };
}

export function reqString(cmd: Record<string, unknown>, key: string): string | undefined {
  const v = cmd[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function reqData(cmd: Record<string, unknown>, key: string): Uint8Array | undefined {
  const v = cmd[key];
  return v instanceof Uint8Array ? new Uint8Array(v) : undefined;
}

/** Typed view over os.extra bags used by app/provisioning handlers. */
export function extraMap(s: DeviceSnapshot, key: string): Record<string, Record<string, unknown>> {
  const cur = s.os.extra[key];
  if (!cur || typeof cur !== "object" || Array.isArray(cur)) s.os.extra[key] = {};
  return s.os.extra[key] as Record<string, Record<string, unknown>>;
}

export interface ProvisioningProfileRec {
  uuid: string;
  name: string;
  expiryDate?: string; // ISO
  managed: boolean;
}

export function provisioningProfiles(s: DeviceSnapshot): ProvisioningProfileRec[] {
  const cur = s.os.extra.provisioningProfiles;
  if (!Array.isArray(cur)) s.os.extra.provisioningProfiles = [];
  return s.os.extra.provisioningProfiles as ProvisioningProfileRec[];
}
