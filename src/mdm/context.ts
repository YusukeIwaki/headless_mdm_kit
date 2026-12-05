// Handler context shared by mdm/ and ddm/ (structural, avoids import cycles).
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { MdmTransport } from "../contracts/transport.ts";

export interface DeviceCtx {
  snap: DeviceSnapshot;
  save(): void;
  log(kind: string, detail?: Record<string, unknown>): void;
  transport(): MdmTransport;
  /** Full enrollment-profile install path (used by InstallProfile when it carries com.apple.mdm). */
  enrollWithProfile(bytes: Uint8Array): Promise<void>;
  /** Unenrollment flow (B-ENR-17); used when RemoveProfile targets the MDM profile. Optional for test contexts. */
  unenroll?(): Promise<void>;
  /** Local (non-MDM-payload) profile install/remove goes through profile engine directly. */
}
