import type { DeclarationHandler } from "./types.ts";
import { managedApps, setManagedApps, type DdmManagedApp } from "../state.ts";
// com.apple.configuration.app.managed (apply: multiple;
// declarative/declarations/configurations/app.managed.yaml). Simulated install:
// Required apps go queued -> managed instantly (no real download), Optional apps
// are only tracked (state "optional") until present, matching the
// app.managed.list state vocabulary in declarative/status/app.managed.list.yaml.
// The engine removes tracked apps whose declaration stops being active:
// Required installs are deleted with the declaration, Optional user keeps the
// app but it becomes unmanaged （推測 modelled on InstallBehavior semantics).
function bundleIdOf(payload: Record<string, unknown>, fallback: string): string {
  if (typeof payload.BundleID === "string" && payload.BundleID) return payload.BundleID;
  if (typeof payload.AppComposedIdentifier === "string" && payload.AppComposedIdentifier) {
    return payload.AppComposedIdentifier.replace(/\s*\([^)]*\)\s*$/, ""); // "Bundle-ID (Team-ID)" form
  }
  // AppStoreID-only: a real device resolves the bundle id via the store; the
  // simulator keeps a stable synthetic identifier (推測).
  if (payload.AppStoreID !== undefined) return `store:${payload.AppStoreID}`;
  // ManifestURL-only: bundle id lives in the manifest, which we do not fetch.
  return fallback;
}

export const handler: DeclarationHandler = (snap, decl) => {
  const bundleId = bundleIdOf(decl.Payload, decl.Identifier);
  const install = ((decl.Payload.InstallBehavior as Record<string, unknown> | undefined)?.Install === "Required")
    ? "Required" as const : "Optional" as const;
  const tracked = managedApps(snap);
  const existing = tracked[bundleId];
  if (existing && existing.declarationIdentifier !== decl.Identifier) {
    const sd = snap.ddm.declarations[decl.Identifier];
    if (sd && !sd.reasons.some((r) => r.code === "Error.DuplicateConfiguredApp")) {
      sd.reasons.push({ code: "Error.DuplicateConfiguredApp", description: `${bundleId} already managed by ${existing.declarationIdentifier}` });
      sd.active = false;
    }
    return;
  }
  const app = snap.apps.find((a) => a.identifier === bundleId);
  let entry: DdmManagedApp;
  if (install === "Required") {
    if (app) { app.managed = true; app.state = "managed"; }
    else snap.apps.push({ identifier: bundleId, name: bundleId.split(".").pop() ?? bundleId, version: "1.0", shortVersion: "1.0", managed: true, state: "managed" });
    entry = { declarationIdentifier: decl.Identifier, install, state: "managed" };
  } else if (app) {
    app.managed = true; if (app.state === "installed") app.state = "managed";
    entry = { declarationIdentifier: decl.Identifier, install, state: "managed" };
  } else {
    entry = { declarationIdentifier: decl.Identifier, install, state: "optional" };
  }
  tracked[bundleId] = entry;
  setManagedApps(snap, tracked);
};
