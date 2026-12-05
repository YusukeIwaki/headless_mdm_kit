import type { CommandHandler } from "./types.ts";

// SecurityInfo (B-CMD-05): iOS-relevant subset of information.security.yaml.
// macOS-only keys (FDE_*, Firewall, SIP, SecureBoot...) are omitted.
export const handler: CommandHandler = async (ctx) => {
  const s = ctx.snap;
  const grace = s.os.extra.passcodeLockGracePeriod;
  return {
    SecurityInfo: {
      HardwareEncryptionCaps: 3, // file/data protection capable (simulated constant)
      PasscodePresent: s.passcodePresent,
      PasscodeCompliant: s.passcodeCompliant,
      PasscodeCompliantWithProfiles: s.passcodeCompliant,
      ...(typeof grace === "number" ? { PasscodeLockGracePeriod: grace, PasscodeLockGracePeriodEnforced: grace } : {}),
      ManagementStatus: {
        EnrolledViaDEP: Boolean(s.os.extra.enrolledViaDep),
        UserApprovedEnrollment: Boolean(s.enrollment),
        IsUserEnrollment: s.enrollmentType === "user",
        IsActivationLockManageable: s.supervised,
      },
    },
  };
};
