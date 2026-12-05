// Device generation (ARCH §9): mdmb New() rules adapted to iOS values —
// UDID = uppercase UUID, serial = 12 chars from [0-9A-Z] minus I,L,O.
import type { DeviceSnapshot, DeviceTemplate } from "../contracts/device.ts";
import { emptyDdmState } from "../contracts/ddm.ts";

const SERIAL_CHARS = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // I, L, O excluded
function randFrom(chars: string, n: number): string {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => chars[b % chars.length]).join("");
}
function fakeMac(): string {
  const b = new Uint8Array(6); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

let counter = 0;
export function createSnapshot(t: DeviceTemplate = {}): DeviceSnapshot {
  const now = new Date().toISOString();
  const serial = randFrom(SERIAL_CHARS, 12);
  counter++;
  return {
    udid: crypto.randomUUID().toUpperCase(),
    state: "created",
    supervised: t.supervised ?? false,
    enrollmentType: t.enrollmentType ?? "device",
    lockState: "unlocked",
    awaitingConfiguration: false,
    lostMode: { enabled: false },
    passcodePresent: false,
    passcodeCompliant: false,
    ddmEnabled: false,
    power: "on",
    os: {
      deviceName: `${t.deviceNamePrefix ?? "Sim iPhone"} ${counter}`,
      modelName: t.modelName ?? "iPhone",
      model: "D93AP",
      productName: t.productName ?? "iPhone17,2",
      osVersion: t.osVersion ?? "18.2",
      buildVersion: t.buildVersion ?? "22C152",
      serialNumber: serial,
      imei: "35" + randFrom("0123456789", 13),
      batteryLevel: 0.87,
      deviceCapacity: 256,
      availableDeviceCapacity: 201.4,
      wifiMac: fakeMac(),
      bluetoothMac: fakeMac(),
      bluetoothOn: true,
      timeZone: "Asia/Tokyo",
      extra: {},
    },
    profiles: [],
    apps: [
      { identifier: "com.apple.mobilesafari", name: "Safari", version: "18.2", shortVersion: "18.2", managed: false, state: "installed" },
      { identifier: "com.apple.Preferences", name: "Settings", version: "18.2", shortVersion: "18.2", managed: false, state: "installed" },
    ],
    keychain: {},
    ddm: emptyDdmState(),
    createdAt: now,
    updatedAt: now,
  };
}

/** EraseDevice / console reset: keep hardware identity, wipe everything else. */
export function resetSnapshot(s: DeviceSnapshot): void {
  const fresh = createSnapshot({
    productName: s.os.productName, modelName: s.os.modelName,
    osVersion: s.os.osVersion, buildVersion: s.os.buildVersion,
    supervised: s.supervised, enrollmentType: s.enrollmentType,
  });
  fresh.udid = s.udid;
  fresh.os.serialNumber = s.os.serialNumber;
  fresh.os.deviceName = s.os.modelName;
  fresh.createdAt = s.createdAt;
  Object.assign(s, fresh);
  // Optional keys are absent (not undefined-valued) on the fresh snapshot,
  // so Object.assign alone would keep the wiped device's enrollment alive.
  delete s.enrollment;
  delete s.pendingResult;
  delete s.enrollmentId;
}
