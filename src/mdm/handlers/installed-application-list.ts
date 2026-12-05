import type { CommandHandler } from "./types.ts";
import type { InstalledApp } from "../../contracts/device.ts";

// InstalledApplicationList (B-CMD-07): item keys per
// application.installed.list.yaml. `Items` (iOS 26 short-item request) limits
// which item keys are returned; Identifiers/ManagedAppsOnly filter the set.
function appEntry(a: InstalledApp, items?: string[]): Record<string, unknown> {
  const full: Record<string, unknown> = {
    Identifier: a.identifier,
    Name: a.name,
    Version: a.version,
    ShortVersion: a.shortVersion,
    ExternalVersionIdentifier: 1,
    BundleSize: 1024 * 1024,
    DynamicSize: 0,
    IsValidated: true,
    Installing: a.state === "installing",
    DownloadWaiting: a.state === "queued",
    DownloadFailed: a.state === "failed",
    DownloadPaused: false,
    DownloadCancelled: false,
    AppStoreVendable: !a.identifier.startsWith("manifest:"),
    DeviceBasedVPP: a.managed,
    BetaApp: false,
    AdHocCodeSigned: a.identifier.startsWith("manifest:"),
    HasUpdateAvailable: false,
    IsAppClip: false,
    Source: a.managed ? "MDM" : "User",
  };
  if (!items) return full;
  const out: Record<string, unknown> = { Identifier: a.identifier };
  for (const k of items) if (k in full) out[k] = full[k];
  return out;
}

export const handler: CommandHandler = async (ctx, cmd) => {
  let apps = ctx.snap.apps;
  if (cmd.ManagedAppsOnly) apps = apps.filter((a) => a.managed);
  if (Array.isArray(cmd.Identifiers)) apps = apps.filter((a) => (cmd.Identifiers as string[]).includes(a.identifier));
  const items = Array.isArray(cmd.Items) ? (cmd.Items as string[]) : undefined;
  return { InstalledApplicationList: apps.map((a) => appEntry(a, items)) };
};
