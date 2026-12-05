// QueryProjector (ARCH §5.4): DeviceInformation values projected from SimOsState.
// Key set + per-key rules from apple/device-management
// mdm/commands/information.device.yaml (read 2026-12-05): the command is an
// AccessRights "Special Case" — rights apply per query key (16 = device info,
// 32 = network info, per mdm/profiles/com.apple.mdm.yaml AccessRights), and
// several keys are forbidden under User Enrollment. Unknown keys return
// undefined and are omitted (BEHAVIOR B-CMD-01; marked inference there).
import type { DeviceSnapshot } from "../contracts/device.ts";

const RIGHT_DEVICE_INFO = 16;
const RIGHT_NETWORK_INFO = 32;

/** Keys gated by the network-information right (MACs, carrier, roaming). */
const NETWORK_KEYS = new Set([
  "WiFiMAC", "BluetoothMAC", "EthernetMAC", "PhoneNumber", "ICCID",
  "CurrentCarrierNetwork", "SIMCarrierNetwork", "SubscriberCarrierNetwork",
  "CarrierSettingsVersion", "SubscriberMCC", "SubscriberMNC", "CurrentMCC",
  "CurrentMNC", "DataRoamingEnabled", "VoiceRoamingEnabled", "IsRoaming",
  "PersonalHotspotEnabled", "IsNetworkTethered", "CellularTechnology",
  "ServiceSubscriptions", "ModemFirmwareVersion",
]);

/** Keys gated by the device-information right. */
const DEVICE_INFO_KEYS = new Set([
  "SerialNumber", "DeviceCapacity", "AvailableDeviceCapacity", "IMEI", "MEID",
]);

/** Forbidden under User Enrollment (yaml `userenrollment: mode: forbidden`). */
const USER_ENROLLMENT_FORBIDDEN = new Set([
  "UDID", "SerialNumber", "IMEI", "MEID", "ICCID", "PhoneNumber",
  "WiFiMAC", "BluetoothMAC", "EthernetMAC", "DeviceCapacity",
  "AvailableDeviceCapacity", "EASDeviceIdentifier",
]);

function extraBool(s: DeviceSnapshot, key: string, fallback: boolean): boolean {
  const v = s.os.extra[key];
  return typeof v === "boolean" ? v : fallback;
}

export function deviceInformationValue(s: DeviceSnapshot, key: string): unknown {
  if (s.enrollmentType === "user" && USER_ENROLLMENT_FORBIDDEN.has(key)) return undefined;
  const rights = s.enrollment?.accessRights;
  if (rights !== undefined) {
    if (NETWORK_KEYS.has(key) && (rights & RIGHT_NETWORK_INFO) === 0) return undefined;
    if (DEVICE_INFO_KEYS.has(key) && (rights & RIGHT_DEVICE_INFO) === 0) return undefined;
  }
  const os = s.os;
  switch (key) {
    case "UDID": return s.udid;
    case "DeviceName": return os.deviceName;
    case "OSVersion": return os.osVersion;
    case "BuildVersion": return os.buildVersion;
    case "SupplementalBuildVersion": return os.buildVersion;
    case "ModelName": return os.modelName;
    case "Model": return os.model;
    case "ProductName": return os.productName;
    case "SerialNumber": return os.serialNumber;
    case "IMEI": return os.imei;
    case "MEID": return os.extra.meid ?? "";
    case "ICCID": return os.extra.iccid ?? "8981100000000000000";
    case "PhoneNumber": return os.extra.phoneNumber; // unset unless console/template provides one
    case "BatteryLevel": return os.batteryLevel;
    case "HasBattery": return true;
    case "DeviceCapacity": return os.deviceCapacity;
    case "AvailableDeviceCapacity": return os.availableDeviceCapacity;
    case "IsSupervised": return s.supervised;
    case "IsMultiUser": return false;
    case "IsMDMLostModeEnabled": return s.lostMode.enabled;
    case "AwaitingConfiguration": return s.awaitingConfiguration;
    case "WiFiMAC": return os.wifiMac;
    case "BluetoothMAC": return os.bluetoothMac;
    case "TimeZone": return os.timeZone;
    case "PushToken": return s.enrollment ? Buffer.from(s.enrollment.tokenHex, "hex") : undefined;
    case "IsActivationLockEnabled": return extraBool(s, "activationLockEnabled", false);
    case "IsActivationLockSupported": return true;
    case "ActivationLockAllowedWhileSupervised": return s.supervised;
    case "IsDeviceLocatorServiceEnabled": return extraBool(s, "deviceLocatorEnabled", false);
    case "IsCloudBackupEnabled": return extraBool(s, "cloudBackupEnabled", false);
    case "IsDoNotDisturbInEffect": return extraBool(s, "doNotDisturb", false);
    case "iTunesStoreAccountIsActive": return extraBool(s, "itunesAccountActive", false);
    case "PersonalHotspotEnabled": return extraBool(s, "personalHotspotEnabled", false);
    case "DataRoamingEnabled": return extraBool(s, "dataRoamingEnabled", false);
    case "VoiceRoamingEnabled": return extraBool(s, "voiceRoamingEnabled", false);
    case "IsRoaming": return extraBool(s, "isRoaming", false);
    case "IsNetworkTethered": return false;
    case "CellularTechnology": return 4; // GSM/LTE-era value used by mdmb-style sims (inference)
    case "ModemFirmwareVersion": return os.extra.modemFirmwareVersion ?? "3.01.02";
    case "CurrentCarrierNetwork": return os.extra.carrierNetwork ?? "SimCarrier";
    case "SIMCarrierNetwork": return os.extra.carrierNetwork ?? "SimCarrier";
    case "SubscriberCarrierNetwork": return os.extra.carrierNetwork ?? "SimCarrier";
    case "CarrierSettingsVersion": return os.extra.carrierSettingsVersion ?? "60.0";
    case "SubscriberMCC": return os.extra.subscriberMcc ?? "440";
    case "SubscriberMNC": return os.extra.subscriberMnc ?? "10";
    case "CurrentMCC": return os.extra.subscriberMcc ?? "440";
    case "CurrentMNC": return os.extra.subscriberMnc ?? "10";
    case "EASDeviceIdentifier": return s.udid.replace(/-/g, "").slice(0, 32);
    case "LocalHostName": return os.deviceName.replace(/[^A-Za-z0-9-]/g, "-");
    case "HostName": return (os.extra.hostName as string | undefined) ?? os.deviceName.replace(/[^A-Za-z0-9-]/g, "-");
    case "DiagnosticSubmissionEnabled": return extraBool(s, "diagnosticSubmissionEnabled", false);
    case "AppAnalyticsEnabled": return extraBool(s, "appAnalyticsEnabled", false);
    case "OrganizationName": return os.extra.organizationName;
    case "SupportsiOSAppInstalls": return true;
    case "PINRequiredForEraseDevice": return false;
    case "PINRequiredForDeviceLock": return false;
    case "MaximumResidentUsers": return 0; // not Shared iPad
    case "MDMOptions": return os.extra.mdmOptions;
    case "OSUpdateSettings": return os.extra.softwareUpdateSettings;
    case "SoftwareUpdateSettings": return os.extra.softwareUpdateSettings;
    case "AccessibilitySettings": return os.extra.accessibilitySettings;
    case "ServiceSubscriptions": return os.extra.serviceSubscriptions;
    default: return os.extra[key];
  }
}

export function projectQueries(s: DeviceSnapshot, queries: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const q of queries) {
    const v = deviceInformationValue(s, q);
    if (v !== undefined) out[q] = v;
  }
  return out;
}
