import type { CommandHandler } from "./types.ts";
import { cmdError, formatError, reqData } from "./helpers.ts";
import { applyProfile, parseProfile, toInstalledProfile } from "../../profile/index.ts";

// InstallProfile (B-CMD-15): Payload runs through the same profile engine as
// local installs. Unparseable payloads are Error (invalid profile), a missing
// or mistyped Payload key is CommandFormatError (B-ERR-02).
export const handler: CommandHandler = async (ctx, cmd) => {
  const bytes = reqData(cmd, "Payload");
  if (!bytes) return formatError("InstallProfile requires Payload (data)");
  let parsed;
  try {
    parsed = parseProfile(bytes);
  } catch (e) {
    return cmdError(12001, `Invalid profile: ${String(e)}`);
  }
  if (parsed.isEncrypted) {
    return cmdError(12002, "Encrypted profiles unsupported (ARCH U-05)");
  }
  if (parsed.mdmPayload) {
    // Re-delivery of the MDM profile itself: ServerURL must match (B-ENR-03).
    const enr = ctx.snap.enrollment;
    if (enr && parsed.mdmPayload.ServerURL !== enr.serverUrl) {
      return cmdError(12003, "MDM profile ServerURL mismatch");
    }
    if (!enr) {
      try { await ctx.enrollWithProfile(bytes); } catch (e) { return cmdError(12010, `Enrollment failed: ${String(e)}`); }
      return {};
    }
  }
  applyProfile(ctx.snap, toInstalledProfile(parsed, bytes, "mdm"), parsed);
  ctx.save();
  return {};
};
