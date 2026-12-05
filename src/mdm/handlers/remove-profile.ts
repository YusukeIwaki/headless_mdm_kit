import type { CommandHandler } from "./types.ts";
import { cmdError, formatError, reqString } from "./helpers.ts";
import { removeProfileByIdentifier } from "../../profile/index.ts";

// RemoveProfile (B-CMD-16): PayloadRemovalDisallowed blocks removal; removing
// the MDM enrollment profile itself is the unenrollment flow (B-ENR-17).
export const handler: CommandHandler = async (ctx, cmd) => {
  const id = reqString(cmd, "Identifier");
  if (!id) return formatError("RemoveProfile requires Identifier");
  const s = ctx.snap;
  const profile = s.profiles.find((p) => p.payloadIdentifier === id);
  if (!profile) return cmdError(12004, `Profile not found: ${id}`);
  if (profile.removalDisallowed) {
    return cmdError(12011, `Profile removal disallowed: ${id}`);
  }
  if (s.enrollment && s.enrollment.profileIdentifier === id) {
    // Removing the MDM profile unenrolls the device (CheckOut best-effort is
    // the actor's unenroll path when wired; otherwise clear state inline).
    if (ctx.unenroll) await ctx.unenroll();
    else {
      removeProfileByIdentifier(s, id);
      s.enrollment = undefined;
      s.ddmEnabled = false;
      s.state = "created";
      ctx.save();
    }
    ctx.log("profile.mdm-removed-unenrolled", { identifier: id });
    return {};
  }
  removeProfileByIdentifier(s, id);
  ctx.save();
  return {};
};
