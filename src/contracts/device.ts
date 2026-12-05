// Frozen contract (ARCHITECTURE §12): device state types. No implementation here.
export type DeviceState = "created" | "enrolling" | "enrolled" | "unenrolling" | "erasing";
export type LockState = "unlocked" | "locked" | "locked-before-first-unlock";
export type EnrollmentType = "device" | "user" | "account-device";
export type PowerState = "on" | "off" | "restarting";

export interface MdmEnrollment {
  topic: string;
  serverUrl: string;
  checkInUrl: string;
  accessRights: number;
  signMessage: boolean;
  checkOutWhenRemoved: boolean;
  serverCapabilities: string[];
  identityCertificateUuid?: string;
  /** pseudo-APNs credentials (persisted; ARCH §6.2) */
  tokenHex: string;
  pushMagic: string;
  unlockTokenB64: string;
  profileIdentifier: string;
}

export interface InstalledProfile {
  payloadIdentifier: string;
  payloadUuid: string;
  displayName?: string;
  organization?: string;
  description?: string;
  removalDisallowed: boolean;
  isEncrypted: boolean;
  source: "mdm" | "local";
  /** raw profile plist bytes, base64 (blob-ified later; skeleton keeps inline) */
  rawB64: string;
  payloads: Array<{ type: string; identifier: string; uuid: string; summary: Record<string, unknown> }>;
}

export interface InstalledApp {
  identifier: string; // bundle id
  name: string;
  version: string;
  shortVersion: string;
  managed: boolean;
  state: string; // e.g. managed | queued | downloading | installing | failed
}

export interface SimOsState {
  deviceName: string;
  modelName: string; // "iPhone"
  model: string; // "D93AP" style — unused keys are omitted from queries
  productName: string; // "iPhone17,2"
  osVersion: string;
  buildVersion: string;
  serialNumber: string;
  imei: string;
  batteryLevel: number; // 0..1
  deviceCapacity: number; // GB
  availableDeviceCapacity: number;
  wifiMac: string;
  bluetoothMac: string;
  bluetoothOn: boolean;
  timeZone: string;
  wallpaper?: string; // data-url-ish label/blob ref
  lockMessage?: string;
  lockPhoneNumber?: string;
  /** free-form extra DeviceInformation material values (extension point) */
  extra: Record<string, unknown>;
}

export interface DeviceSnapshot {
  udid: string;
  enrollmentId?: string;
  state: DeviceState;
  supervised: boolean;
  enrollmentType: EnrollmentType;
  lockState: LockState;
  awaitingConfiguration: boolean;
  lostMode: { enabled: boolean; message?: string; phoneNumber?: string; footnote?: string };
  passcodePresent: boolean;
  passcodeCompliant: boolean;
  ddmEnabled: boolean;
  power: PowerState;
  os: SimOsState;
  enrollment?: MdmEnrollment;
  profiles: InstalledProfile[];
  apps: InstalledApp[];
  /** Connect result not yet acknowledged by server (0..1). Persist before send. */
  pendingResult?: Record<string, unknown>;
  keychain: { identityUuid?: string; privateKeyPem?: string; publicKeyPem?: string };
  ddm: import("./ddm.ts").DdmDeviceState;
  createdAt: string;
  updatedAt: string;
}

export interface DeviceTemplate {
  productName?: string;
  modelName?: string;
  osVersion?: string;
  buildVersion?: string;
  supervised?: boolean;
  enrollmentType?: EnrollmentType;
  deviceNamePrefix?: string;
}
