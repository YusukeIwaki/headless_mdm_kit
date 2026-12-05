import type { CommandHandler } from "./types.ts";
import { cmdError } from "./helpers.ts";

// DeviceLocation (B-CMD-13): only while MDM Lost Mode is enabled; otherwise
// Error. Coordinates are a fixed simulated fix (console may override via
// os.extra.location) — response keys per device.lostmode.location.yaml.
export const handler: CommandHandler = async (ctx) => {
  const s = ctx.snap;
  if (!s.lostMode.enabled) {
    return cmdError(12013, "DeviceLocation requires MDM Lost Mode to be enabled");
  }
  const loc = (s.os.extra.location as Record<string, number> | undefined) ?? {};
  return {
    Latitude: loc.latitude ?? 35.681236,
    Longitude: loc.longitude ?? 139.767125,
    HorizontalAccuracy: loc.horizontalAccuracy ?? 10,
    VerticalAccuracy: loc.verticalAccuracy ?? 10,
    Altitude: loc.altitude ?? 40,
    Speed: 0,
    Course: 0,
    Timestamp: new Date(),
  };
};
