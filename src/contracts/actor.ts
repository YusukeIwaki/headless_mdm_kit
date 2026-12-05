// Frozen contract (ARCHITECTURE §2.1, §12).
import type { DeviceSnapshot } from "./device.ts";

export type ConsoleAction =
  | { type: "wake" }
  | { type: "token-update" }
  | { type: "lock" }
  | { type: "unlock" }
  | { type: "set-passcode"; present: boolean; compliant?: boolean }
  | { type: "power"; power: "on" | "off" }
  | { type: "restart-sim" }
  | { type: "unenroll" }
  | { type: "reset" }
  | { type: "ddm-sync" }
  | { type: "set-os-version"; osVersion: string; buildVersion?: string };

export type DeviceEvent =
  | { kind: "wake"; topic: string; pushMagic: string; apnsId?: string; source: "apns" | "manual" | "poll" }
  | { kind: "timer"; timerId: string }
  | { kind: "action"; action: ConsoleAction }
  | { kind: "restore" };

export interface DeviceActor {
  readonly udid: string;
  enqueue(ev: DeviceEvent): void;
  run(ev: DeviceEvent): Promise<void>;
  snapshot(): DeviceSnapshot;
}
