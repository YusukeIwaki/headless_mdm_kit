// StatusEngine (ARCH §8, BEHAVIOR B-DDM-13/14/16, B-ERR-08): status-item value
// providers, dotted-name -> nested-dict conversion, incremental (diff) reports
// with `_removed` array entries, and the implicit subscriptions.
//
// Item shapes follow apple/device-management declarative/status/*.yaml and its
// examples/ JSON (app.managed.list, softwareupdate.pending-version,
// management.declarations, management.client-capabilities). Reason casing is
// the lowercase form from declarative/status/statusreason.yaml (U-08 tentative).
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { DeclarationCategory, StatusReport } from "../contracts/ddm.ts";
import { DECLARATION_TYPES, KNOWN_STATUS_ITEMS } from "./catalog.ts";
import { getExtra, managedApps, softwareUpdate, EXTRA_TEST } from "./state.ts";
import { versionAtLeast } from "./state.ts";

function categoryKey(cat: DeclarationCategory): string {
  return { Activations: "activations", Configurations: "configurations", Assets: "assets", Management: "management" }[cat];
}

export function managementDeclarations(s: DeviceSnapshot): Record<string, unknown> {
  const out: Record<string, unknown[]> = { activations: [], configurations: [], assets: [], management: [] };
  for (const sd of Object.values(s.ddm.declarations).sort((x, y) => x.declaration.Identifier.localeCompare(y.declaration.Identifier))) {
    out[categoryKey(sd.category)].push({
      identifier: sd.declaration.Identifier,
      "server-token": sd.declaration.ServerToken,
      active: sd.active,
      valid: sd.valid,
      ...(sd.reasons.length ? { reasons: sd.reasons } : {}),
    });
  }
  return out;
}

/** Declaration Types this (simulated) client accepts at its current OS version. */
export function supportedDeclarationTypes(osVersion: string): Record<DeclarationCategory, string[]> {
  const out: Record<DeclarationCategory, string[]> = { Activations: [], Configurations: [], Assets: [], Management: [] };
  for (const [type, spec] of Object.entries(DECLARATION_TYPES)) {
    if (spec.ios === "n/a") continue;
    if (spec.ios && !versionAtLeast(osVersion, spec.ios)) continue;
    out[spec.category].push(type);
  }
  for (const k of Object.keys(out) as DeclarationCategory[]) out[k].sort();
  return out;
}

export function clientCapabilities(osVersion = "18.2"): Record<string, unknown> {
  const sup = supportedDeclarationTypes(osVersion);
  return {
    "supported-versions": ["1.0.0"],
    "supported-features": {},
    "supported-payloads": {
      declarations: {
        activations: sup.Activations,
        configurations: sup.Configurations,
        assets: sup.Assets,
        management: sup.Management,
      },
      "status-items": SUPPORTED_STATUS_ITEMS,
    },
  };
}

function appManagedList(s: DeviceSnapshot): Array<Record<string, unknown>> {
  const tracked = managedApps(s);
  return Object.entries(tracked).sort(([a], [b]) => a.localeCompare(b)).map(([bundleId, info]) => {
    const app = s.apps.find((a) => a.identifier === bundleId);
    return {
      identifier: bundleId,
      "declaration-identifier": info.declarationIdentifier,
      ...(app ? { name: app.name, version: app.version, "short-version": app.shortVersion } : {}),
      state: info.state,
      ...(info.reasons?.length ? { reasons: info.reasons } : {}),
    };
  });
}

function certificateList(s: DeviceSnapshot): Array<Record<string, unknown>> {
  // Certificates the simulator knows about: identity/cert payloads inside
  // installed profiles. The sim holds no DER parsing, so only identifier-level
  // entries are reported (推測: real items carry parsed cert fields).
  const out: Array<Record<string, unknown>> = [];
  for (const p of s.profiles) {
    for (const pl of p.payloads) {
      if (pl.type.includes("certificate") || pl.type.includes("pkcs12") || pl.type.includes("scep") || pl.type.includes("acme")) {
        out.push({ identifier: pl.identifier, "payload-type": pl.type });
      }
    }
  }
  return out;
}

const ACCOUNT_LIST_ITEMS = new Set(KNOWN_STATUS_ITEMS.filter((n) => n.startsWith("account.list.")));

/** Flat value for one status item, or undefined when this client cannot provide it. */
export function statusItemValue(s: DeviceSnapshot, name: string): unknown {
  const su = softwareUpdate(s);
  switch (name) {
    case "device.identifier.udid": return s.udid;
    case "device.identifier.serial-number": return s.os.serialNumber;
    case "device.model.family": return s.os.modelName; // e.g. "iPhone" (predicate examples compare against 'AppleTV')
    case "device.model.identifier": return s.os.productName; // e.g. "iPhone17,2"
    case "device.model.marketing-name": return s.os.deviceName;
    case "device.operating-system.version": return s.os.osVersion;
    case "device.operating-system.build-version": return s.os.buildVersion;
    case "device.operating-system.family": return "iOS";
    case "device.operating-system.marketing-name": return `iOS ${s.os.osVersion}`;
    case "passcode.is-present": return s.passcodePresent;
    case "passcode.is-compliant": return s.passcodeCompliant;
    case "mdm.enrollment-type": // rangelist: none|supervised|device|user
      if (!s.enrollment) return "none";
      return s.enrollmentType === "user" ? "user" : s.supervised ? "supervised" : "device";
    case "mdm.push-magic": return s.enrollment?.pushMagic;
    case "mdm.push-token": return s.enrollment?.tokenHex;
    case "mdm.is-awaiting-configuration": return s.awaitingConfiguration;
    case "mdm.is-shared-ipad": return false;
    case "mdm.is-return-to-service": return false;
    case "app.managed.list": return appManagedList(s);
    case "softwareupdate.install-state": return su?.installState ?? "none";
    case "softwareupdate.pending-version": return {
      "os-version": su?.pendingVersion?.osVersion ?? "",
      "build-version": su?.pendingVersion?.buildVersion ?? "",
      ...(su?.pendingVersion?.targetLocalDateTime ? { "target-local-date-time": su.pendingVersion.targetLocalDateTime } : {}),
    };
    case "softwareupdate.install-reason": // {reason: [...]}; empty list = nothing pending
      return { reason: su?.pendingVersion ? ["mdm"] : [] };
    case "softwareupdate.failure-reason": return su?.failureReason ?? [];
    case "security.certificate.list": return certificateList(s);
    case "security.lockdown-mode": return false;
    case "management.declarations": return managementDeclarations(s);
    case "management.client-capabilities": return clientCapabilities(s.os.osVersion);
    // Test items (declarative/status/test.*.yaml): fixed values so servers can
    // exercise their parsers; string-value mirrors the last management.test Echo.
    case "test.string-value": {
      const tests = getExtra<Record<string, { echo?: string }>>(s, EXTRA_TEST, {});
      const echoes = Object.values(tests).map((t) => t.echo).filter(Boolean);
      return echoes[echoes.length - 1] ?? "simulator";
    }
    case "test.boolean-value": return true;
    case "test.integer-value": return 42;
    case "test.real-value": return 1.5;
    case "test.array-value": return ["simulator"];
    case "test.dictionary-value": return { simulator: true };
    default:
      // Account items: the simulator holds no accounts, so an empty list is the
      // truthful value rather than an error.
      if (ACCOUNT_LIST_ITEMS.has(name)) return [];
      return undefined;
  }
}

/** Status items with a real provider above; advertised in client-capabilities. */
export const SUPPORTED_STATUS_ITEMS: string[] = [
  "device.identifier.udid", "device.identifier.serial-number",
  "device.model.family", "device.model.identifier", "device.model.marketing-name",
  "device.operating-system.version", "device.operating-system.build-version",
  "device.operating-system.family", "device.operating-system.marketing-name",
  "passcode.is-present", "passcode.is-compliant",
  "mdm.enrollment-type", "mdm.push-magic", "mdm.push-token",
  "mdm.is-awaiting-configuration", "mdm.is-shared-ipad", "mdm.is-return-to-service",
  "app.managed.list",
  "softwareupdate.install-state", "softwareupdate.pending-version",
  "softwareupdate.install-reason", "softwareupdate.failure-reason",
  "security.certificate.list", "security.lockdown-mode",
  "management.declarations", "management.client-capabilities",
  "test.string-value", "test.boolean-value", "test.integer-value",
  "test.real-value", "test.array-value", "test.dictionary-value",
  ...KNOWN_STATUS_ITEMS.filter((n) => n.startsWith("account.list.")),
].filter((n) => KNOWN_STATUS_ITEMS.includes(n));

export const IMPLICIT_ITEMS = ["management.declarations", "management.client-capabilities"];

/** Items a report should cover: implicit + subscribed, deduped. Unknown names are kept (they become Errors). */
export function subscribedItems(s: DeviceSnapshot): string[] {
  return [...new Set([...IMPLICIT_ITEMS, ...s.ddm.subscriptions])];
}

export function nest(flat: Record<string, unknown>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(flat)) {
    const parts = name.split(".");
    let cur = root;
    for (const p of parts.slice(0, -1)) cur = (cur[p] ??= {}) as Record<string, unknown>;
    cur[parts[parts.length - 1]] = value;
  }
  return root;
}

function nestedLookup(nested: Record<string, unknown> | undefined, dotted: string): unknown {
  let cur: unknown = nested;
  for (const p of dotted.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** Incremental array diff with `_removed` tombstones, keyed by `identifier` (app.managed.list shape). */
function diffArrayItem(prev: unknown, next: unknown): unknown[] | undefined {
  if (!Array.isArray(next)) return undefined;
  const prevArr = Array.isArray(prev) ? prev : [];
  const byId = (arr: unknown[]) => new Map(arr.map((x) => [String((x as Record<string, unknown>).identifier ?? JSON.stringify(x)), x]));
  const prevBy = byId(prevArr); const nextBy = byId(next);
  const out: unknown[] = [];
  for (const [id, v] of nextBy) if (JSON.stringify(prevBy.get(id)) !== JSON.stringify(v)) out.push(v);
  for (const id of prevBy.keys()) if (!nextBy.has(id)) out.push({ identifier: id, _removed: true });
  return out;
}

const ARRAY_ITEMS = new Set(["app.managed.list", "security.certificate.list", ...ACCOUNT_LIST_ITEMS]);

export interface BuiltReport { report: StatusReport; /** full current values, nested (what to persist as lastStatusSent on success) */ current: Record<string, unknown>; changed: boolean }

/**
 * Build a StatusReport for the current state. Incremental reports contain only
 * items whose value changed since `lastStatusSent` (array items are diffed per
 * element with `_removed`); full reports contain everything (B-DDM-13/15).
 * Items with no provider go to Errors with Error.MissingState (推測 — the exact
 * code for an unavailable item is not pinned in the schemas we read).
 */
export function buildStatusReport(s: DeviceSnapshot, opts: { full?: boolean } = {}): BuiltReport {
  const names = subscribedItems(s);
  const fullFlat: Record<string, unknown> = {};
  const errors: StatusReport["Errors"] = [];
  for (const n of names) {
    const v = statusItemValue(s, n);
    if (v === undefined) errors.push({ StatusItem: n, Reasons: [{ code: "Error.MissingState", description: `no provider for ${n} in simulator` }] });
    else fullFlat[n] = v;
  }
  const current = nest(fullFlat);
  if (opts.full || !s.ddm.lastStatusSent) {
    return { report: { StatusItems: current, Errors: errors, ...(opts.full ? { FullReport: true } : {}) }, current, changed: true };
  }
  const flat: Record<string, unknown> = {};
  for (const [n, v] of Object.entries(fullFlat)) {
    const prev = nestedLookup(s.ddm.lastStatusSent, n);
    if (ARRAY_ITEMS.has(n)) {
      const d = diffArrayItem(prev, v);
      if (d && d.length) flat[n] = d;
    } else if (JSON.stringify(prev) !== JSON.stringify(v)) flat[n] = v;
  }
  // Items that disappeared from the subscription set are simply not reported
  // (the server keeps its last value until the next FullReport).
  const changed = Object.keys(flat).length > 0;
  return { report: { StatusItems: nest(flat), Errors: errors }, current, changed };
}
