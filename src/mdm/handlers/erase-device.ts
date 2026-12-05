import type { CommandHandler } from "./types.ts";
import { resetSnapshot } from "../../device/factory.ts";

// EraseDevice (B-CMD-28/B-ST-03): wipe to `created`, hardware identity kept.
// Options per device.erase.yaml: PreserveDataPlan / DisallowProximitySetup /
// ObliterationBehavior / ReturnToService — recorded; the RTS re-enrollment
// sequence itself is B-CHK-08 (P2), so we only leave a pending marker.
export const handler: CommandHandler = async (ctx, cmd) => {
  const rts = cmd.ReturnToService as Record<string, unknown> | undefined;
  ctx.log("device.erase-requested", {
    preserveDataPlan: Boolean(cmd.PreserveDataPlan),
    disallowProximitySetup: Boolean(cmd.DisallowProximitySetup),
    obliterationBehavior: typeof cmd.ObliterationBehavior === "string" ? cmd.ObliterationBehavior : undefined,
    returnToService: Boolean(rts?.Enabled ?? rts),
  });
  // The connect loop persists this result as pendingResult *after* we return
  // and stops when enrollment is gone, so wiping now is safe (B-ST-03: the
  // Acknowledged report is generated before the wipe takes effect server-side).
  const pending = ctx.snap.pendingResult;
  resetSnapshot(ctx.snap);
  // resetSnapshot Object.assigns a fresh snapshot, which has no enrollment
  // key at all — clear it explicitly or the old enrollment would survive.
  ctx.snap.enrollment = undefined;
  ctx.snap.enrollmentId = undefined;
  ctx.snap.pendingResult = pending;
  if (rts && (rts.Enabled ?? true)) ctx.snap.os.extra.returnToServicePending = true;
  ctx.save();
  ctx.log("device.erased", {});
  return {};
};
