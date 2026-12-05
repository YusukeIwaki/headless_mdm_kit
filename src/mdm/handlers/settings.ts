import type { CommandHandler } from "./types.ts";
import { errorChain } from "../../contracts/mdm.ts";
import { formatError, MDM_DOMAIN, extraMap } from "./helpers.ts";

// Settings (B-CMD-36): Item kinds per settings.yaml. Each item reports its own
// Status (+ErrorChain on failure) in the response Settings array; the command
// itself is Acknowledged even when individual items fail. Values land in
// SimOsState/os.extra so DeviceInformation and the screen mock project them,
// and console actions can override them later (one-shot semantics).
export const handler: CommandHandler = async (ctx, cmd) => {
  const s = ctx.snap;
  const items = cmd.Settings;
  if (!Array.isArray(items) || items.some((i) => !i || typeof i !== "object" || typeof (i as Record<string, unknown>).Item !== "string")) {
    return formatError("Settings requires Settings (array of {Item,...})");
  }
  const results = (items as Array<Record<string, unknown>>).map((item) => {
    const fail = (msg: string) => ({ Item: item.Item, Status: "Error", ErrorChain: errorChain(12014, MDM_DOMAIN, msg) });
    switch (item.Item) {
      case "DeviceName":
        if (typeof item.DeviceName !== "string") return fail("DeviceName item requires DeviceName (string)");
        s.os.deviceName = item.DeviceName; break;
      case "HostName":
        if (typeof item.HostName !== "string") return fail("HostName item requires HostName (string)");
        s.os.extra.hostName = item.HostName; break;
      case "Wallpaper":
        if (item.Image !== undefined && !(item.Image instanceof Uint8Array)) return fail("Wallpaper Image must be data");
        s.os.wallpaper = item.Image ? `<image ${(item.Image as Uint8Array).length} bytes>` : s.os.wallpaper;
        if (item.Where !== undefined) s.os.extra.wallpaperWhere = item.Where;
        break;
      case "Bluetooth": s.os.bluetoothOn = Boolean(item.Enabled); break;
      case "DataRoaming": s.os.extra.dataRoamingEnabled = Boolean(item.Enabled); break;
      case "VoiceRoaming": s.os.extra.voiceRoamingEnabled = Boolean(item.Enabled); break;
      case "PersonalHotspot": s.os.extra.personalHotspotEnabled = Boolean(item.Enabled); break;
      case "TimeZone":
        if (typeof item.TimeZone !== "string") return fail("TimeZone item requires TimeZone (string)");
        s.os.timeZone = item.TimeZone; break;
      case "DiagnosticSubmission": s.os.extra.diagnosticSubmissionEnabled = Boolean(item.Enabled); break;
      case "AppAnalytics": s.os.extra.appAnalyticsEnabled = Boolean(item.Enabled); break;
      case "PasscodeLockGracePeriod":
        if (typeof item.PasscodeLockGracePeriod !== "number") return fail("PasscodeLockGracePeriod must be a number");
        s.os.extra.passcodeLockGracePeriod = item.PasscodeLockGracePeriod; break;
      case "ApplicationConfiguration": {
        if (typeof item.Identifier !== "string" || typeof item.Configuration !== "object" || !item.Configuration) {
          return fail("ApplicationConfiguration requires Identifier + Configuration");
        }
        extraMap(s, "appConfigurations")[item.Identifier] = item.Configuration as Record<string, unknown>;
        return { Item: item.Item, Identifier: item.Identifier, Status: "Acknowledged" };
      }
      case "ApplicationAttributes": {
        if (typeof item.Identifier !== "string" || typeof item.Attributes !== "object" || !item.Attributes) {
          return fail("ApplicationAttributes requires Identifier + Attributes");
        }
        extraMap(s, "appAttributes")[item.Identifier] = item.Attributes as Record<string, unknown>;
        return { Item: item.Item, Identifier: item.Identifier, Status: "Acknowledged" };
      }
      case "OrganizationInfo": s.os.extra.organizationInfo = item; s.os.extra.organizationName = item.Name; break;
      case "MDMOptions": s.os.extra.mdmOptions = item; break;
      case "SoftwareUpdateSettings": s.os.extra.softwareUpdateSettings = item; break;
      case "AccessibilitySettings": s.os.extra.accessibilitySettings = item; break;
      case "MaximumResidentUsers": case "SharedDeviceConfiguration": case "DefaultApplications":
        return fail(`${String(item.Item)} is not supported on this (non-Shared-iPad) iOS device`);
      default:
        return fail(`Unknown Settings item: ${String(item.Item)}`);
    }
    return { Item: item.Item, Status: "Acknowledged" };
  });
  ctx.save();
  return { Settings: results };
};
