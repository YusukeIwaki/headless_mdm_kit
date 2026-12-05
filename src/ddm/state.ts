// DDM-derived device state that has no home in the frozen contracts
// (src/contracts/*). It rides in SimOsState.extra under `ddm.*` keys — the same
// extension slot the Settings command handler uses (`settings.<Item>` in
// src/mdm/handlers/settings.ts) — so it persists/restores with the snapshot
// without touching frozen contract types. Keys are namespaced so
// DeviceInformation only ever returns them if a server queries the exact name.
import type { DeviceSnapshot } from "../contracts/device.ts";

export const EXTRA_MANAGED_APPS = "ddm.managedApps";
export const EXTRA_SOFTWARE_UPDATE = "ddm.softwareUpdate";
export const EXTRA_LEGACY_PROFILES = "ddm.legacyProfiles";
export const EXTRA_LEGACY_DATA = "ddm.legacyProfileData";
export const EXTRA_ASSET_STATE = "ddm.assetState";
export const EXTRA_TEST = "ddm.test";

export interface DdmManagedApp {
  declarationIdentifier: string;
  install: "Required" | "Optional";
  /** app.managed.list state vocabulary (declarative/status/app.managed.list.yaml) */
  state: string;
  reasons?: Array<{ code: string; description?: string }>;
}

export interface DdmSoftwareUpdate {
  installState: "none" | "downloading" | "prepared" | "installing" | "failed";
  pendingVersion?: { osVersion: string; buildVersion: string; targetLocalDateTime?: string };
  enforcedBy?: string; // declaration Identifier
  failureReason?: Array<{ code: string; description?: string }>;
  installReason?: string;
}

export interface DdmAssetState {
  serverToken: string;
  status: "ok" | "failed" | "not-fetched";
  reasonCode?: string; // Error.AssetCannotBe{Downloaded,Verified,Deserialized}
  description?: string;
  size?: number;
  sha256?: string;
  contentType?: string;
  /** inline cache for data assets consumed by configurations (capped in assets.ts) */
  dataB64?: string;
  fetchedAt?: string;
}

export function getExtra<T>(snap: DeviceSnapshot, key: string, fallback: T): T {
  const v = snap.os.extra[key];
  return v === undefined ? fallback : (v as T);
}
export function setExtra(snap: DeviceSnapshot, key: string, value: unknown): void {
  if (value === undefined) delete snap.os.extra[key];
  else snap.os.extra[key] = value;
}

export function managedApps(snap: DeviceSnapshot): Record<string, DdmManagedApp> {
  return getExtra(snap, EXTRA_MANAGED_APPS, {});
}
export function setManagedApps(snap: DeviceSnapshot, v: Record<string, DdmManagedApp>): void {
  setExtra(snap, EXTRA_MANAGED_APPS, Object.keys(v).length ? v : undefined);
}
export function softwareUpdate(snap: DeviceSnapshot): DdmSoftwareUpdate | undefined {
  return getExtra<DdmSoftwareUpdate | undefined>(snap, EXTRA_SOFTWARE_UPDATE, undefined);
}
export function setSoftwareUpdate(snap: DeviceSnapshot, v: DdmSoftwareUpdate | undefined): void {
  setExtra(snap, EXTRA_SOFTWARE_UPDATE, v);
}
export function assetStates(snap: DeviceSnapshot): Record<string, DdmAssetState> {
  return getExtra(snap, EXTRA_ASSET_STATE, {});
}
export function setAssetStates(snap: DeviceSnapshot, v: Record<string, DdmAssetState>): void {
  setExtra(snap, EXTRA_ASSET_STATE, Object.keys(v).length ? v : undefined);
}

/** Numeric dotted-version compare: "18.2" > "17.10" > "17.2"; non-numeric parts fall back to string compare. */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split("."); const pb = String(b).split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = Number(pa[i] ?? 0); const nb = Number(pb[i] ?? 0);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      const sa = pa[i] ?? ""; const sb = pb[i] ?? "";
      if (sa !== sb) return sa < sb ? -1 : 1;
      continue;
    }
    if (na !== nb) return na - nb;
  }
  return 0;
}
export function versionAtLeast(actual: string, required: string): boolean {
  return compareVersions(actual, required) >= 0;
}
