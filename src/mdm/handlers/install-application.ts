import type { CommandHandler } from "./types.ts";
import { formatError, extraMap } from "./helpers.ts";
import type { DeviceCtx } from "../context.ts";
import type { PlistDict, ConnectReport } from "../../contracts/mdm.ts";

// InstallApplication / InstallEnterpriseApplication (B-CMD-18/19).
// Keys per application.install{,.enterprise}.yaml. The simulated install
// completes synchronously: queued -> installing -> managed collapses into the
// final state, which ManagedApplicationList/InstalledApplicationList project.
export async function installApp(ctx: DeviceCtx, cmd: PlistDict, enterprise: boolean): Promise<Partial<ConnectReport>> {
  const s = ctx.snap;
  let id = typeof cmd.Identifier === "string" ? cmd.Identifier : undefined;
  if (!id && cmd.iTunesStoreID !== undefined) id = `store:${cmd.iTunesStoreID}`;
  if (!id && typeof cmd.ManifestURL === "string") {
    // Real devices fetch the manifest plist to learn the bundle id; for the
    // simulator derive a stable pseudo-id from the URL unless one was given.
    id = `manifest:${Buffer.from(cmd.ManifestURL).toString("hex").slice(0, 16)}`;
  }
  if (!id) return formatError("InstallApplication requires Identifier, iTunesStoreID, or ManifestURL");

  const changeToManaged = cmd.ChangeManagementState === "Managed";
  const installAsManaged = cmd.InstallAsManaged !== false; // default true in spec
  const existing = s.apps.find((a) => a.identifier === id);
  if (existing) {
    if (changeToManaged || installAsManaged) { existing.managed = true; existing.state = "managed"; }
  } else {
    s.apps.push({
      identifier: id,
      name: id.startsWith("store:") || id.startsWith("manifest:") ? id : (id.split(".").pop() ?? id),
      version: "1.0", shortVersion: "1.0",
      managed: installAsManaged,
      state: installAsManaged ? "managed" : "installed",
    });
  }
  if (cmd.ManagementFlags !== undefined) extraMap(s, "appManagementFlags")[id] = { flags: cmd.ManagementFlags as never };
  if (cmd.Configuration && typeof cmd.Configuration === "object") {
    extraMap(s, "appConfigurations")[id] = cmd.Configuration as Record<string, unknown>;
  }
  if (cmd.Attributes && typeof cmd.Attributes === "object") {
    extraMap(s, "appAttributes")[id] = cmd.Attributes as Record<string, unknown>;
  }
  ctx.save();
  ctx.log("app.installed", { identifier: id, enterprise, managed: installAsManaged });
  return { Identifier: id, State: installAsManaged ? "Managed" : "UserInstalledApp" };
}

export const handler: CommandHandler = (ctx, cmd) => installApp(ctx, cmd, false);
export const enterpriseHandler: CommandHandler = (ctx, cmd) => installApp(ctx, cmd, true);
