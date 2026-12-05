import type { DeclarationHandler } from "./types.ts";
import { compareVersions, setSoftwareUpdate, softwareUpdate } from "../state.ts";
// com.apple.configuration.softwareupdate.enforcement.specific (apply: multiple;
// declarative/declarations/configurations/softwareupdate.enforcement.specific.yaml).
// Simulated model (BEHAVIOR B-DDM-09; the real GDMF catalog is NOT reproduced —
// ARCH §9): any target newer than the current simulated OS is "available".
// Before TargetLocalDateTime the update is pending (install-state "prepared");
// at/after the deadline the simulated OS version/build switch immediately.
// Enforcement is evaluated lazily on every reevaluate() (syncs and device
// state changes) because the engine has no DDM-specific timer hook; a device
// that sits idle past the deadline updates at its next evaluation （推測 —
// the real device enforces on its own timer, ~1h after boot at the latest).
export const handler: DeclarationHandler = (snap, decl) => {
  const targetVersion = String(decl.Payload.TargetOSVersion ?? "");
  const targetBuild = decl.Payload.TargetBuildVersion as string | undefined;
  const deadline = String(decl.Payload.TargetLocalDateTime ?? "");
  const cmp = compareVersions(snap.os.osVersion, targetVersion);
  const satisfied = cmp > 0 || (cmp === 0 && (!targetBuild || targetBuild === snap.os.buildVersion));
  if (satisfied) return; // nothing pending for this declaration

  const nowLocal = localDateTime(new Date());
  if (nowLocal >= deadline) {
    // Deadline reached: force-install (simulated instantaneous update).
    snap.os.osVersion = targetVersion;
    if (targetBuild) snap.os.buildVersion = targetBuild;
    setSoftwareUpdate(snap, { installState: "none", enforcedBy: decl.Identifier });
    return;
  }
  // Pending: keep the earliest deadline when several enforcements compete.
  const cur = softwareUpdate(snap);
  if (!cur?.pendingVersion || deadline < (cur.pendingVersion.targetLocalDateTime ?? "9999")) {
    setSoftwareUpdate(snap, {
      installState: "prepared",
      pendingVersion: { osVersion: targetVersion, buildVersion: targetBuild ?? "", targetLocalDateTime: deadline },
      enforcedBy: decl.Identifier,
    });
  }
};

/** `yyyy-mm-ddThh:mm:ss` in local time — lexicographically comparable with TargetLocalDateTime. */
export function localDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
