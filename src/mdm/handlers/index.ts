// Command registry (ARCH §12 rule 2): one line per RequestType.
// Unlisted types fall through to the dispatcher's Unknown-command Error (mdmb behavior).
// Rights/supervised values verified against apple/device-management
// mdm/commands/*.yaml + mdm/profiles/com.apple.mdm.yaml AccessRights (2026-12-05).
import type { CommandHandler } from "./types.ts";
import { handler as deviceInformation } from "./device-information.ts";
import { handler as profileList } from "./profile-list.ts";
import { handler as installProfile } from "./install-profile.ts";
import { handler as removeProfile } from "./remove-profile.ts";
import { handler as deviceLock } from "./device-lock.ts";
import { handler as eraseDevice } from "./erase-device.ts";
import { handler as installedApplicationList } from "./installed-application-list.ts";
import { handler as settings } from "./settings.ts";
import { handler as clearPasscode } from "./clear-passcode.ts";
import { restartHandler, shutdownHandler } from "./power.ts";
import { enableHandler as enableLostMode, disableHandler as disableLostMode, playSoundHandler } from "./lost-mode.ts";
import { handler as deviceConfigured } from "./device-configured.ts";
import { handler as installApplication, enterpriseHandler as installEnterpriseApplication } from "./install-application.ts";
import { handler as removeApplication } from "./remove-application.ts";
import { handler as declarativeManagement } from "./declarative-management.ts";
import { handler as certificateList } from "./certificate-list.ts";
import { handler as restrictions } from "./restrictions.ts";
import { handler as securityInfo } from "./security-info.ts";
import { handler as deviceLocation } from "./device-location.ts";
import {
  installHandler as installProvisioningProfile,
  listHandler as provisioningProfileList,
  removeHandler as removeProvisioningProfile,
} from "./provisioning-profiles.ts";
import {
  listHandler as managedApplicationList,
  configurationHandler as managedApplicationConfiguration,
  attributesHandler as managedApplicationAttributes,
  feedbackHandler as managedApplicationFeedback,
} from "./managed-applications.ts";
import { unsupportedHandler, MACOS_ONLY_COMMANDS, NOT_IMPLEMENTED_COMMANDS } from "./unsupported.ts";

export const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  DeviceInformation: deviceInformation,
  ProfileList: profileList,
  InstallProfile: installProfile,
  RemoveProfile: removeProfile,
  DeviceLock: deviceLock,
  EraseDevice: eraseDevice,
  InstalledApplicationList: installedApplicationList,
  Settings: settings,
  ClearPasscode: clearPasscode,
  RestartDevice: restartHandler,
  ShutDownDevice: shutdownHandler,
  EnableLostMode: enableLostMode,
  DisableLostMode: disableLostMode,
  PlayLostModeSound: playSoundHandler,
  DeviceLocation: deviceLocation,
  DeviceConfigured: deviceConfigured,
  InstallApplication: installApplication,
  InstallEnterpriseApplication: installEnterpriseApplication,
  RemoveApplication: removeApplication,
  DeclarativeManagement: declarativeManagement,
  CertificateList: certificateList,
  Restrictions: restrictions,
  SecurityInfo: securityInfo,
  ProvisioningProfileList: provisioningProfileList,
  InstallProvisioningProfile: installProvisioningProfile,
  RemoveProvisioningProfile: removeProvisioningProfile,
  ManagedApplicationList: managedApplicationList,
  ManagedApplicationConfiguration: managedApplicationConfiguration,
  ManagedApplicationAttributes: managedApplicationAttributes,
  ManagedApplicationFeedback: managedApplicationFeedback,
  ...Object.fromEntries(MACOS_ONLY_COMMANDS.map((t) => [t, unsupportedHandler(t, "not supported on iOS")])),
  ...Object.fromEntries(NOT_IMPLEMENTED_COMMANDS.map((t) => [t, unsupportedHandler(t, "not implemented in simulator (P2)")])),
};

/** Commands guaranteed not to return NotNow on iOS (BEHAVIOR B-CON-08). */
export const NOTNOW_EXEMPT = new Set([
  "DeviceInformation", "ProfileList", "DeviceLock", "EraseDevice",
  "ClearPasscode", "ProvisioningProfileList", "InstalledApplicationList", "Restrictions",
]);

/**
 * AccessRights bits (com.apple.mdm.yaml): 1 inspection, 2 profile install/remove,
 * 4 lock/passcode, 8 erase, 16 device info, 32 network info, 64 provisioning
 * inspection, 128 provisioning install/remove, 256 app inspection,
 * 512 restrictions, 1024 security, 2048 settings, 4096 app management.
 * DeviceInformation is a per-key "Special Case" — enforced in query.ts, so it
 * is intentionally absent here. Commands with rights=None are also absent.
 */
export const ACCESS_RIGHTS: Record<string, number> = {
  ProfileList: 1, CertificateList: 1,
  InstallProfile: 2, RemoveProfile: 2,
  DeviceLock: 4, ClearPasscode: 4, RestartDevice: 4, ShutDownDevice: 4,
  EraseDevice: 8,
  ProvisioningProfileList: 64,
  InstallProvisioningProfile: 128, RemoveProvisioningProfile: 128,
  InstalledApplicationList: 256,
  Restrictions: 512,
  SecurityInfo: 1024,
  Settings: 2048,
  InstallApplication: 4096, InstallEnterpriseApplication: 4096, RemoveApplication: 4096,
  ManagedApplicationList: 4096, ManagedApplicationConfiguration: 4096,
  ManagedApplicationAttributes: 4096, ManagedApplicationFeedback: 4096,
};

/** Commands whose iOS spec entry has supervised: true (BEHAVIOR B-CON-09). */
export const SUPERVISED_REQUIRED = new Set([
  "RestartDevice", "ShutDownDevice",
  "EnableLostMode", "DisableLostMode", "PlayLostModeSound", "DeviceLocation",
  "DeviceConfigured",
]);
