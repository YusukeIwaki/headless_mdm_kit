import type { CommandHandler } from "./types.ts";
import { cmdError } from "./helpers.ts";

// Known-but-unsupported RequestTypes. BEHAVIOR §4.6: macOS-centric commands
// must answer Error (not supported on iOS), never the Unknown-command error.
// P2 iOS commands not yet implemented answer the same way with a distinct
// description so servers/tests can tell "known" from "unknown" (B-CON-09).
export function unsupportedHandler(type: string, reason: string): CommandHandler {
  return async () => cmdError(12021 + 100, `${type}: ${reason}`);
}

export const MACOS_ONLY_COMMANDS = [
  "AccountConfiguration", "SetAutoAdminPassword", "DeleteUser", "LogOutUser",
  "UnlockUserAccount", "SetFirmwarePassword", "VerifyFirmwarePassword",
  "SetRecoveryLock", "VerifyRecoveryLock", "RotateFileVaultKey",
  "EnableRemoteDesktop", "DisableRemoteDesktop", "LOMDeviceRequest",
  "LOMSetupRequest", "RequestMirroring", "StopMirroring",
  "TriggerEnhancedLogCollection", "CancelEnhancedLogCollection",
  "ClearActivationLockBypassCode", "ContentCachingInformation",
] as const;

export const NOT_IMPLEMENTED_COMMANDS = [
  // P2 in BEHAVIOR §4 (registered so they are not reported as Unknown).
  "ManagedMediaList", "UserList", "AvailableOSUpdates", "OSUpdateStatus",
  "ActivationLockBypassCode", "ValidateApplications", "ApplyRedemptionCode",
  "InviteToProgram", "ActiveNSExtensions", "NSExtensionMappings",
  "InstallMedia", "RemoveMedia", "ClearRestrictionsPassword",
  "UserConfigured", "RefreshCellularPlans",
  "ScheduleOSUpdate", "ScheduleOSUpdateScan",
] as const;
