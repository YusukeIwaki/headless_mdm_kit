// ScreenProjector (ARCH §10.1): pure projection DeviceSnapshot -> ScreenModel.
import type { DeviceSnapshot } from "../contracts/device.ts";

export type ScreenModel =
  | { kind: "off" }
  | { kind: "setup"; awaitingConfiguration: boolean }
  | { kind: "lock"; message?: string; phoneNumber?: string; lostMode: boolean }
  | { kind: "passcode" }
  | { kind: "home"; wallpaper?: string; apps: Array<{ identifier: string; name: string; state: string; managed: boolean }>; banners: string[] };

export function projectScreen(s: DeviceSnapshot): ScreenModel {
  if (s.power === "off") return { kind: "off" };
  if (s.awaitingConfiguration) return { kind: "setup", awaitingConfiguration: true };
  if (s.lostMode.enabled) return { kind: "lock", message: s.lostMode.message, phoneNumber: s.lostMode.phoneNumber, lostMode: true };
  if (s.lockState !== "unlocked") {
    return s.passcodePresent && s.lockState === "locked"
      ? { kind: "lock", message: s.os.lockMessage, phoneNumber: s.os.lockPhoneNumber, lostMode: false }
      : { kind: "lock", message: s.os.lockMessage, phoneNumber: s.os.lockPhoneNumber, lostMode: false };
  }
  const banners: string[] = [];
  if (s.state !== "enrolled") banners.push("未登録");
  if (s.ddmEnabled) banners.push("DDM有効");
  if (s.pendingResult) banners.push("未報告結果あり");
  return {
    kind: "home",
    wallpaper: s.os.wallpaper,
    apps: s.apps.map((a) => ({ identifier: a.identifier, name: a.name, state: a.state, managed: a.managed })),
    banners,
  };
}
