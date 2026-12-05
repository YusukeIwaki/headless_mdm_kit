// CheckIn message builders (ARCH §5.2). Fields per apple/device-management
// mdm/checkin/{authenticate,tokenupdate,checkout}.yaml (prior research 3/5).
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { CheckInMessage } from "../contracts/mdm.ts";

function identityKeys(s: DeviceSnapshot): Record<string, unknown> {
  return s.enrollmentType === "user"
    ? { EnrollmentID: s.enrollmentId ?? s.udid }
    : { UDID: s.udid };
}

export function buildAuthenticate(s: DeviceSnapshot): CheckInMessage {
  const enr = s.enrollment!;
  const msg: CheckInMessage = {
    MessageType: "Authenticate",
    Topic: enr.topic,
    DeviceName: s.os.deviceName,
    ModelName: s.os.modelName,
    Model: s.os.model,
    OSVersion: s.os.osVersion,
    BuildVersion: s.os.buildVersion,
    ProductName: s.os.productName,
    ...identityKeys(s),
  };
  if (s.enrollmentType !== "user") { // forbidden under User Enrollment
    msg.SerialNumber = s.os.serialNumber;
    msg.IMEI = s.os.imei;
  }
  return msg;
}

export function buildTokenUpdate(s: DeviceSnapshot): CheckInMessage {
  const enr = s.enrollment!;
  const msg: CheckInMessage = {
    MessageType: "TokenUpdate",
    Topic: enr.topic,
    Token: Buffer.from(enr.tokenHex, "hex"),
    PushMagic: enr.pushMagic,
    ...identityKeys(s),
  };
  if (s.enrollmentType !== "user") msg.UnlockToken = Buffer.from(enr.unlockTokenB64, "base64");
  if (s.awaitingConfiguration) msg.AwaitingConfiguration = true;
  return msg;
}

export function buildCheckOut(s: DeviceSnapshot): CheckInMessage {
  return { MessageType: "CheckOut", Topic: s.enrollment!.topic, ...identityKeys(s) };
}

export function generatePushCredentials(): { tokenHex: string; pushMagic: string; unlockTokenB64: string } {
  const token = new Uint8Array(32); crypto.getRandomValues(token);
  const unlock = new Uint8Array(32); crypto.getRandomValues(unlock);
  return {
    tokenHex: Buffer.from(token).toString("hex"),
    pushMagic: crypto.randomUUID().toUpperCase(),
    unlockTokenB64: Buffer.from(unlock).toString("base64"),
  };
}
