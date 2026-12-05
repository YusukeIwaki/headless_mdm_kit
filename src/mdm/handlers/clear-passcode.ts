import type { CommandHandler } from "./types.ts";
import { cmdError, formatError, reqData } from "./helpers.ts";

// ClearPasscode (B-CMD-29): only with the UnlockToken the device escrowed in
// TokenUpdate (passcode.clear.yaml requires UnlockToken). User Enrollment
// never sends an UnlockToken, so the command cannot succeed there.
export const handler: CommandHandler = async (ctx, cmd) => {
  const token = reqData(cmd, "UnlockToken");
  if (!token) return formatError("ClearPasscode requires UnlockToken (data)");
  const enr = ctx.snap.enrollment;
  if (!enr || ctx.snap.enrollmentType === "user") {
    return cmdError(12006, "ClearPasscode not available for this enrollment");
  }
  if (Buffer.from(token).toString("base64") !== enr.unlockTokenB64) {
    return cmdError(12007, "UnlockToken does not match the escrowed token");
  }
  ctx.snap.passcodePresent = false;
  ctx.snap.passcodeCompliant = false;
  if (ctx.snap.lockState === "locked") ctx.snap.lockState = "unlocked";
  ctx.save();
  return {};
};
