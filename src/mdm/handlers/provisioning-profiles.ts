import type { CommandHandler } from "./types.ts";
import { cmdError, formatError, reqData, reqString, provisioningProfiles } from "./helpers.ts";
import { parsePlist } from "../../plist/index.ts";

// Provisioning profile trio (B-CMD-06/17). Real .mobileprovision files are
// CMS-wrapped plists; the simulator extracts the embedded plist when present
// and otherwise derives a stable UUID from the bytes (content validation is
// intentionally minimal, per BEHAVIOR B-CMD-17).
function extractProvisioning(bytes: Uint8Array): { uuid: string; name: string; expiryDate?: string } {
  const text = Buffer.from(bytes).toString("latin1");
  const start = text.indexOf("<?xml");
  const end = text.lastIndexOf("</plist>");
  if (start >= 0 && end > start) {
    try {
      const v = parsePlist(Buffer.from(text.slice(start, end + "</plist>".length), "utf8")) as Record<string, unknown>;
      const exp = v.ExpirationDate;
      return {
        uuid: String(v.UUID ?? crypto.randomUUID().toUpperCase()),
        name: String(v.Name ?? "Provisioning Profile"),
        expiryDate: exp instanceof Date ? exp.toISOString() : (typeof exp === "string" ? exp : undefined),
      };
    } catch { /* fall through to derived identity */ }
  }
  const hex = Buffer.from(bytes).toString("hex");
  const seed = (hex + "0".repeat(32)).slice(0, 32).toUpperCase();
  return {
    uuid: `${seed.slice(0, 8)}-${seed.slice(8, 12)}-${seed.slice(12, 16)}-${seed.slice(16, 20)}-${seed.slice(20, 32)}`,
    name: "Provisioning Profile",
  };
}

export const installHandler: CommandHandler = async (ctx, cmd) => {
  const bytes = reqData(cmd, "ProvisioningProfile");
  if (!bytes) return formatError("InstallProvisioningProfile requires ProvisioningProfile (data)");
  const rec = { ...extractProvisioning(bytes), managed: true };
  const list = provisioningProfiles(ctx.snap).filter((p) => p.uuid !== rec.uuid);
  list.push(rec);
  ctx.snap.os.extra.provisioningProfiles = list;
  ctx.save();
  return {};
};

export const listHandler: CommandHandler = async (ctx, cmd) => {
  const list = provisioningProfiles(ctx.snap)
    .filter((p) => !cmd.ManagedOnly || p.managed)
    .map((p) => ({
      Name: p.name,
      UUID: p.uuid,
      ...(p.expiryDate ? { ExpiryDate: new Date(p.expiryDate) } : {}),
    }));
  return { ProvisioningProfileList: list };
};

export const removeHandler: CommandHandler = async (ctx, cmd) => {
  const uuid = reqString(cmd, "UUID");
  if (!uuid) return formatError("RemoveProvisioningProfile requires UUID");
  const before = provisioningProfiles(ctx.snap);
  const after = before.filter((p) => p.uuid !== uuid);
  if (after.length === before.length) return cmdError(12012, `Provisioning profile not found: ${uuid}`);
  ctx.snap.os.extra.provisioningProfiles = after;
  ctx.save();
  return {};
};
