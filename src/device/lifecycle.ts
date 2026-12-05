// Device power/sleep lifecycle + restore normalization (ARCH §3, §6.3;
// BEHAVIOR §6 B-ST-*). Pure snapshot transitions shared by the actor
// (device/index.ts) and the pseudo-APNs delivery gate (push/index.ts).
//
// Sleep/offline model: the frozen DeviceSnapshot has no dedicated sleep or
// network field, so (design decision, partly 推測):
// - "offline"  == power "off"/"restarting": the MDM daemon does not run,
//   pushes are held by the pseudo-APNs (B-ST-07) and console actions that
//   need a running device are ignored.
// - "asleep"   == screen locked (lockState "locked" or BFU): like a real
//   device, the daemon (mdmd equivalent) still wakes on push and starts a
//   Connect session; individual commands may then answer NotNow (B-CON-07).
import type { DeviceSnapshot } from "../contracts/device.ts";
import { emptyDdmState } from "../contracts/ddm.ts";
import { resetSnapshot } from "./factory.ts";

export type SleepState = "off" | "restarting" | "before-first-unlock" | "asleep" | "awake";

export function sleepState(s: DeviceSnapshot): SleepState {
  if (s.power === "off") return "off";
  if (s.power === "restarting") return "restarting";
  if (s.lockState === "locked-before-first-unlock") return "before-first-unlock";
  if (s.lockState === "locked") return "asleep";
  return "awake";
}

/**
 * Whether the daemon can act on a wake signal right now: enrolled (B-ST-02),
 * powered on (B-ST-07). Asleep/BFU devices still qualify — the push wakes
 * the daemon and command-level NotNow rules take it from there.
 */
export function canReceivePush(s: DeviceSnapshot): boolean {
  return s.state === "enrolled" && s.power === "on" && Boolean(s.enrollment);
}

/** Same gate for starting a CheckIn/Connect exchange. */
export function canConnect(s: DeviceSnapshot): boolean {
  return canReceivePush(s);
}

/** Short machine-readable reason a push must be held, for the push log. */
export function heldReason(s: DeviceSnapshot): string {
  if (!s.enrollment) return "held-not-enrolled";
  if (s.power === "off") return "held-power-off";
  if (s.power === "restarting") return "held-restarting";
  if (s.state !== "enrolled") return `held-state-${s.state}`;
  return "held";
}

/** Cold boot: the device comes up before first unlock (B-ST-04). */
export function applyPowerOn(s: DeviceSnapshot): void {
  s.power = "on";
  s.lockState = "locked-before-first-unlock";
}

export function applyPowerOff(s: DeviceSnapshot): void {
  s.power = "off";
  // lockState is left as-is; the next boot re-enters BFU via applyPowerOn.
}

/**
 * Simulated reboot completes synchronously in the skeleton's time model
 * (matching mdm/handlers/power.ts): the device ends powered on, BFU.
 */
export function applyRestart(s: DeviceSnapshot): void {
  applyPowerOn(s);
}

export interface RestoreNormalization {
  repairs: string[];
  /** push token of an enrollment that normalization cleared, if any */
  clearedTokenHex?: string;
}

/**
 * Repair states that only exist mid-transition when the process died during
 * one (interrupt/resume, B-ST-08):
 * - "erasing"     -> finish the wipe (resetSnapshot, identity preserved)
 * - "unenrolling" -> finish locally; CheckOut is best-effort and never
 *   resent (B-CHK-04), whether or not it escaped before the crash
 * - "enrolling"   -> roll back to "created" (B-ST-01: enrollment counts
 *   only once TokenUpdate succeeded AND the enrolled snapshot committed)
 * - power "restarting" -> the reboot completes across the restart
 * The caller persists, drops any held push for clearedTokenHex, and
 * re-indexes the push token.
 */
export function normalizeOnRestore(s: DeviceSnapshot): RestoreNormalization {
  const repairs: string[] = [];
  let clearedTokenHex: string | undefined;

  if (s.state === "erasing") {
    clearedTokenHex = s.enrollment?.tokenHex.toLowerCase();
    resetSnapshot(s);
    repairs.push("erase-completed");
  } else if (s.state === "unenrolling") {
    clearedTokenHex = s.enrollment?.tokenHex.toLowerCase();
    const profileId = s.enrollment?.profileIdentifier;
    if (profileId) s.profiles = s.profiles.filter((p) => p.payloadIdentifier !== profileId);
    s.enrollment = undefined;
    s.ddmEnabled = false;
    s.ddm = emptyDdmState();
    s.pendingResult = undefined;
    s.keychain = {};
    s.state = "created";
    repairs.push("unenroll-completed");
  } else if (s.state === "enrolling") {
    clearedTokenHex = s.enrollment?.tokenHex.toLowerCase();
    s.enrollment = undefined;
    s.pendingResult = undefined;
    s.state = "created";
    repairs.push("enroll-rolled-back");
  }

  if (s.state === "enrolled" && !s.enrollment) {
    s.state = "created";
    repairs.push("enrolled-without-enrollment");
  }
  if (!s.enrollment && s.pendingResult) {
    // A retained result for a dead enrollment (e.g. the EraseDevice result
    // itself) has no server left to report to; it can never be delivered.
    s.pendingResult = undefined;
    repairs.push("pending-result-cleared-no-enrollment");
  }
  if (!s.enrollment && s.ddmEnabled) {
    s.ddmEnabled = false;
    s.ddm = emptyDdmState();
    repairs.push("ddm-cleared-without-enrollment");
  }
  if (s.power === "restarting") {
    applyPowerOn(s);
    repairs.push("restart-completed");
  }
  return { repairs, clearedTokenHex };
}
