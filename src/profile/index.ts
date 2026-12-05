// ProfileEngine (ARCH §4, §5.4): parse + validate .mobileconfig, classify
// payloads, apply to snapshot. Per-payload-type appliers live in payloads/
// (one file per type, registered in PAYLOAD_APPLIERS) — skeleton stores
// unknown types verbatim so ProfileList can return them.
import { parsePlist } from "../plist/index.ts";
import type { DeviceSnapshot, InstalledProfile } from "../contracts/device.ts";

export interface ParsedProfile {
  top: Record<string, unknown>;
  payloads: Array<Record<string, unknown>>;
  mdmPayload?: Record<string, unknown>;
  identityPayloads: Array<Record<string, unknown>>; // scep/acme/pkcs12
  isEncrypted: boolean;
}

const IDENTITY_TYPES = new Set(["com.apple.security.scep", "com.apple.security.acme", "com.apple.security.pkcs12"]);

export function parseProfile(bytes: Uint8Array): ParsedProfile {
  const value = parsePlist(bytes);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("profile is not a plist dictionary");
  const top = value as Record<string, unknown>;
  if (top.PayloadType !== "Configuration") throw new Error(`PayloadType must be Configuration (got ${String(top.PayloadType)})`);
  if (top.EncryptedPayloadContent) return { top, payloads: [], identityPayloads: [], isEncrypted: true };
  const payloads = (top.PayloadContent as Array<Record<string, unknown>> | undefined) ?? [];
  if (!Array.isArray(payloads)) throw new Error("PayloadContent is not an array");
  const mdm = payloads.filter((p) => p.PayloadType === "com.apple.mdm");
  if (mdm.length > 1) throw new Error("more than one MDM payload");
  return {
    top,
    payloads,
    mdmPayload: mdm[0],
    identityPayloads: payloads.filter((p) => IDENTITY_TYPES.has(p.PayloadType as string)),
    isEncrypted: false,
  };
}

function summarize(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k.startsWith("Payload")) continue;
    out[k] = Buffer.isBuffer(v) ? `<data ${(v as Buffer).length} bytes>` : v;
  }
  return out;
}

/** Extension point: payload-type appliers (ARCH §12 rule 2, files in payloads/). */
export type PayloadApplier = (snap: DeviceSnapshot, payload: Record<string, unknown>) => void;
export const PAYLOAD_APPLIERS: Record<string, PayloadApplier> = {
  // e.g. "com.apple.wifi.managed": wifiApplier — added by later feature work.
};

export function toInstalledProfile(parsed: ParsedProfile, raw: Uint8Array, source: "mdm" | "local"): InstalledProfile {
  return {
    payloadIdentifier: String(parsed.top.PayloadIdentifier ?? ""),
    payloadUuid: String(parsed.top.PayloadUUID ?? ""),
    displayName: parsed.top.PayloadDisplayName as string | undefined,
    organization: parsed.top.PayloadOrganization as string | undefined,
    description: parsed.top.PayloadDescription as string | undefined,
    removalDisallowed: Boolean(parsed.top.PayloadRemovalDisallowed),
    isEncrypted: parsed.isEncrypted,
    source,
    rawB64: Buffer.from(raw).toString("base64"),
    payloads: parsed.payloads.map((p) => ({
      type: String(p.PayloadType ?? ""), identifier: String(p.PayloadIdentifier ?? ""),
      uuid: String(p.PayloadUUID ?? ""), summary: summarize(p),
    })),
  };
}

/** Store/replace by PayloadIdentifier and run payload appliers. MDM payload handling is the actor's job. */
export function applyProfile(snap: DeviceSnapshot, installed: InstalledProfile, parsed: ParsedProfile): void {
  snap.profiles = snap.profiles.filter((p) => p.payloadIdentifier !== installed.payloadIdentifier);
  snap.profiles.push(installed);
  for (const p of parsed.payloads) PAYLOAD_APPLIERS[p.PayloadType as string]?.(snap, p);
}

export function removeProfileByIdentifier(snap: DeviceSnapshot, identifier: string): boolean {
  const before = snap.profiles.length;
  snap.profiles = snap.profiles.filter((p) => p.payloadIdentifier !== identifier);
  return snap.profiles.length !== before;
}

/** ProfileList command / console projection of one installed profile. */
export function profileListEntry(p: InstalledProfile): Record<string, unknown> {
  return {
    PayloadUUID: p.payloadUuid,
    PayloadIdentifier: p.payloadIdentifier,
    PayloadVersion: 1,
    PayloadDisplayName: p.displayName,
    PayloadOrganization: p.organization,
    PayloadDescription: p.description,
    PayloadRemovalDisallowed: p.removalDisallowed,
    HasRemovalPasscode: false,
    IsEncrypted: p.isEncrypted,
    IsManaged: p.source === "mdm",
    Source: p.source === "mdm" ? "MDM" : "User",
    PayloadContent: p.payloads.map((pl) => ({
      PayloadType: pl.type, PayloadIdentifier: pl.identifier, PayloadUUID: pl.uuid, PayloadVersion: 1,
    })),
  };
}
