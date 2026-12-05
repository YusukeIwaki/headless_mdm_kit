import type { CommandHandler } from "./types.ts";
import type { DeviceSnapshot } from "../../contracts/device.ts";

// Restrictions (B-CMD-04): effective restrictions projected from installed
// com.apple.applicationaccess payloads (B-PRF-02 material lives in payload
// summaries). Shape per device.restrictions.list.yaml: GlobalRestrictions
// {restrictedBool:{name:{value}}, restrictedValue:{...}} and, when the
// ProfileRestrictions request flag is set, per-profile dicts keyed by UUID.
type RestrictionsDict = { restrictedBool: Record<string, { value: boolean }>; restrictedValue: Record<string, { value: number }> };

function restrictionsFromSummary(summary: Record<string, unknown>): RestrictionsDict {
  const out: RestrictionsDict = { restrictedBool: {}, restrictedValue: {} };
  for (const [k, v] of Object.entries(summary)) {
    if (typeof v === "boolean") out.restrictedBool[k] = { value: v };
    else if (typeof v === "number" && Number.isFinite(v)) out.restrictedValue[k] = { value: v };
  }
  return out;
}

function profileRestrictions(s: DeviceSnapshot): Map<string, RestrictionsDict> {
  const byProfile = new Map<string, RestrictionsDict>();
  for (const p of s.profiles) {
    for (const pl of p.payloads) {
      if (pl.type !== "com.apple.applicationaccess") continue;
      const cur = byProfile.get(p.payloadUuid) ?? { restrictedBool: {}, restrictedValue: {} };
      const add = restrictionsFromSummary(pl.summary);
      Object.assign(cur.restrictedBool, add.restrictedBool);
      Object.assign(cur.restrictedValue, add.restrictedValue);
      byProfile.set(p.payloadUuid, cur);
    }
  }
  return byProfile;
}

export const handler: CommandHandler = async (ctx, cmd) => {
  const byProfile = profileRestrictions(ctx.snap);
  const global: RestrictionsDict = { restrictedBool: {}, restrictedValue: {} };
  for (const r of byProfile.values()) {
    // Most restrictive wins for booleans named allow* (false beats true);
    // other keys take the last applied value. (Simplified merge — inference.)
    for (const [k, v] of Object.entries(r.restrictedBool)) {
      if (k.startsWith("allow") && global.restrictedBool[k]?.value === false) continue;
      global.restrictedBool[k] = v;
    }
    Object.assign(global.restrictedValue, r.restrictedValue);
  }
  const res: Record<string, unknown> = { GlobalRestrictions: global };
  if (cmd.ProfileRestrictions) {
    res.ProfileRestrictions = Object.fromEntries(byProfile.entries());
  }
  return res;
};
