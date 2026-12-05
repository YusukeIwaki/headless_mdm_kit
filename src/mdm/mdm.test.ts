// Unit tests for classic MDM command processing (BEHAVIOR §3/§4, P0/P1).
import { describe, expect, test } from "bun:test";
import { createSnapshot } from "../device/factory.ts";
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { MdmCommand, PlistDict } from "../contracts/mdm.ts";
import { dispatchCommand } from "./connect.ts";
import type { DeviceCtx } from "./context.ts";
import { buildPlist } from "../plist/index.ts";

function makeCtx(snap: DeviceSnapshot, opts: { accessRights?: number } = {}): DeviceCtx & { unenrollCalls: number } {
  snap.enrollment = {
    topic: "com.apple.mgmt.test", serverUrl: "https://mdm.example.test/connect",
    checkInUrl: "https://mdm.example.test/checkin",
    accessRights: opts.accessRights ?? 8191, signMessage: false, checkOutWhenRemoved: true,
    serverCapabilities: [], tokenHex: "ab".repeat(32), pushMagic: "MAGIC-1",
    unlockTokenB64: Buffer.from("unlock-token-0123456789").toString("base64"),
    profileIdentifier: "com.example.mdm.enrollment",
  };
  snap.state = "enrolled";
  const ctx = {
    snap, unenrollCalls: 0,
    save() {}, log() {},
    transport() { throw new Error("transport not used in these tests"); },
    async enrollWithProfile() { throw new Error("unexpected enroll"); },
    async unenroll() {
      ctx.unenrollCalls++;
      snap.enrollment = undefined; snap.state = "created"; snap.ddmEnabled = false;
      snap.profiles = snap.profiles.filter((p) => p.payloadIdentifier !== "com.example.mdm.enrollment");
    },
  };
  return ctx as unknown as DeviceCtx & { unenrollCalls: number };
}

let seq = 0;
function cmd(type: string, extra: PlistDict = {}): MdmCommand {
  return { CommandUUID: `UUID-${++seq}`, Command: { RequestType: type, ...extra } };
}

function profileBytes(identifier: string, payloads: PlistDict[], top: PlistDict = {}): Uint8Array {
  return buildPlist({
    PayloadType: "Configuration", PayloadVersion: 1,
    PayloadIdentifier: identifier, PayloadUUID: `UUID-${identifier}`,
    PayloadDisplayName: identifier, PayloadContent: payloads, ...top,
  });
}

describe("dispatch decision order (B-CON-09)", () => {
  test("unknown RequestType -> Error 12021; macOS-only -> Error but not Unknown", async () => {
    const ctx = makeCtx(createSnapshot());
    const unknown = await dispatchCommand(ctx, cmd("FrobnicateDevice"));
    expect(unknown.Status).toBe("Error");
    expect(unknown.ErrorChain?.[0].ErrorCode).toBe(12021);
    const mac = await dispatchCommand(ctx, cmd("AccountConfiguration"));
    expect(mac.Status).toBe("Error");
    expect(mac.ErrorChain?.[0].LocalizedDescription).toContain("not supported on iOS");
    const p2 = await dispatchCommand(ctx, cmd("ValidateApplications"));
    expect(p2.Status).toBe("Error");
    expect(p2.ErrorChain?.[0].LocalizedDescription).toContain("not implemented");
  });

  test("malformed command -> CommandFormatError", async () => {
    const ctx = makeCtx(createSnapshot());
    const bad = await dispatchCommand(ctx, { CommandUUID: "", Command: { RequestType: "DeviceLock" } });
    expect(bad.Status).toBe("CommandFormatError");
  });

  test("missing AccessRights -> Error; supervised gate -> Error until supervised", async () => {
    const noRights = makeCtx(createSnapshot(), { accessRights: 0 });
    expect((await dispatchCommand(noRights, cmd("DeviceLock"))).Status).toBe("Error");
    const unsup = makeCtx(createSnapshot());
    expect((await dispatchCommand(unsup, cmd("RestartDevice"))).Status).toBe("Error");
    const sup = makeCtx(createSnapshot({ supervised: true }));
    const r = await dispatchCommand(sup, cmd("RestartDevice"));
    expect(r.Status).toBe("Acknowledged");
    expect(sup.snap.lockState).toBe("locked-before-first-unlock");
    expect(sup.snap.power).toBe("on");
  });
});

describe("NotNow conditions (B-CON-07/08)", () => {
  test("before-first-unlock: Settings NotNow, DeviceInformation still runs", async () => {
    const snap = createSnapshot(); snap.lockState = "locked-before-first-unlock";
    const ctx = makeCtx(snap);
    expect((await dispatchCommand(ctx, cmd("Settings", { Settings: [] }))).Status).toBe("NotNow");
    expect((await dispatchCommand(ctx, cmd("DeviceInformation", { Queries: ["UDID"] }))).Status).toBe("Acknowledged");
  });

  test("Setup Assistant: InstallApplication NotNow unless supervised; DeviceConfigured runs (supervised)", async () => {
    const snap = createSnapshot(); snap.awaitingConfiguration = true;
    const ctx = makeCtx(snap);
    expect((await dispatchCommand(ctx, cmd("InstallApplication", { Identifier: "com.example.a" }))).Status).toBe("NotNow");
    const snap2 = createSnapshot({ supervised: true }); snap2.awaitingConfiguration = true;
    const ctx2 = makeCtx(snap2);
    expect((await dispatchCommand(ctx2, cmd("InstallApplication", { Identifier: "com.example.a" }))).Status).toBe("Acknowledged");
    expect((await dispatchCommand(ctx2, cmd("DeviceConfigured"))).Status).toBe("Acknowledged");
    expect(snap2.awaitingConfiguration).toBe(false);
  });
});

describe("DeviceInformation (B-CMD-01)", () => {
  test("projects known keys, omits unknown, formats bad Queries", async () => {
    const ctx = makeCtx(createSnapshot());
    const r = await dispatchCommand(ctx, cmd("DeviceInformation", { Queries: ["UDID", "SerialNumber", "WiFiMAC", "NoSuchKey", "IsSupervised"] }));
    const qr = r.QueryResponses as Record<string, unknown>;
    expect(r.Status).toBe("Acknowledged");
    expect(qr.UDID).toBe(ctx.snap.udid);
    expect(qr.SerialNumber).toBe(ctx.snap.os.serialNumber);
    expect("NoSuchKey" in qr).toBe(false);
    expect((await dispatchCommand(ctx, cmd("DeviceInformation", {}))).Status).toBe("CommandFormatError");
  });

  test("per-key AccessRights: no 32 -> WiFiMAC omitted; no 16 -> SerialNumber omitted", async () => {
    const noNet = makeCtx(createSnapshot(), { accessRights: 8191 & ~32 });
    const r1 = await dispatchCommand(noNet, cmd("DeviceInformation", { Queries: ["UDID", "WiFiMAC", "SerialNumber"] }));
    const q1 = r1.QueryResponses as Record<string, unknown>;
    expect("WiFiMAC" in q1).toBe(false); expect(q1.SerialNumber).toBeDefined();
    const noDev = makeCtx(createSnapshot(), { accessRights: 8191 & ~16 });
    const r2 = await dispatchCommand(noDev, cmd("DeviceInformation", { Queries: ["SerialNumber", "DeviceCapacity", "DeviceName"] }));
    const q2 = r2.QueryResponses as Record<string, unknown>;
    expect("SerialNumber" in q2).toBe(false); expect("DeviceCapacity" in q2).toBe(false);
    expect(q2.DeviceName).toBeDefined();
  });

  test("User Enrollment forbids UDID/SerialNumber/MACs", async () => {
    const snap = createSnapshot({ enrollmentType: "user" }); snap.enrollmentId = "ENR-1";
    const ctx = makeCtx(snap);
    const r = await dispatchCommand(ctx, cmd("DeviceInformation", { Queries: ["UDID", "SerialNumber", "WiFiMAC", "DeviceName", "OSVersion"] }));
    const qr = r.QueryResponses as Record<string, unknown>;
    expect(Object.keys(qr).sort()).toEqual(["DeviceName", "OSVersion"]);
    expect(r.EnrollmentID).toBe("ENR-1");
  });
});

describe("profiles via MDM (B-CMD-02/15/16)", () => {
  const wifi = [{ PayloadType: "com.apple.wifi.managed", PayloadIdentifier: "com.example.wifi", PayloadUUID: "W-1", PayloadVersion: 1, SSID_STR: "CorpNet" }];

  test("InstallProfile -> ProfileList -> RemoveProfile; missing/invalid payload branches", async () => {
    const ctx = makeCtx(createSnapshot());
    expect((await dispatchCommand(ctx, cmd("InstallProfile", {}))).Status).toBe("CommandFormatError");
    expect((await dispatchCommand(ctx, cmd("InstallProfile", { Payload: Buffer.from("not a plist") }))).Status).toBe("Error");
    const ok = await dispatchCommand(ctx, cmd("InstallProfile", { Payload: profileBytes("com.example.wifi.profile", wifi) }));
    expect(ok.Status).toBe("Acknowledged");
    const list = await dispatchCommand(ctx, cmd("ProfileList", { ManagedOnly: true }));
    const entries = list.ProfileList as Array<Record<string, unknown>>;
    expect(entries.map((e) => e.PayloadIdentifier)).toContain("com.example.wifi.profile");
    expect((await dispatchCommand(ctx, cmd("RemoveProfile", { Identifier: "com.example.wifi.profile" }))).Status).toBe("Acknowledged");
    expect(ctx.snap.profiles).toHaveLength(0);
    expect((await dispatchCommand(ctx, cmd("RemoveProfile", { Identifier: "com.example.wifi.profile" }))).Status).toBe("Error");
    expect((await dispatchCommand(ctx, cmd("RemoveProfile", {}))).Status).toBe("CommandFormatError");
  });

  test("PayloadRemovalDisallowed blocks RemoveProfile; MDM profile removal unenrolls", async () => {
    const ctx = makeCtx(createSnapshot());
    await dispatchCommand(ctx, cmd("InstallProfile", { Payload: profileBytes("com.example.locked", wifi, { PayloadRemovalDisallowed: true }) }));
    expect((await dispatchCommand(ctx, cmd("RemoveProfile", { Identifier: "com.example.locked" }))).Status).toBe("Error");
    await dispatchCommand(ctx, cmd("InstallProfile", { Payload: profileBytes("com.example.mdm.enrollment", wifi) }));
    expect((await dispatchCommand(ctx, cmd("RemoveProfile", { Identifier: "com.example.mdm.enrollment" }))).Status).toBe("Acknowledged");
    expect(ctx.unenrollCalls).toBe(1);
    expect(ctx.snap.state).toBe("created");
  });

  test("Restrictions projects applicationaccess payloads (global + per-profile)", async () => {
    const ctx = makeCtx(createSnapshot());
    const restr = [{ PayloadType: "com.apple.applicationaccess", PayloadIdentifier: "com.example.restr", PayloadUUID: "R-1", PayloadVersion: 1, allowCamera: false, allowScreenShot: true, maxFailedAttempts: 6 }];
    await dispatchCommand(ctx, cmd("InstallProfile", { Payload: profileBytes("com.example.restrictions", restr) }));
    const r = await dispatchCommand(ctx, cmd("Restrictions", { ProfileRestrictions: true }));
    const g = r.GlobalRestrictions as { restrictedBool: Record<string, { value: boolean }>; restrictedValue: Record<string, { value: number }> };
    expect(g.restrictedBool.allowCamera.value).toBe(false);
    expect(g.restrictedBool.allowScreenShot.value).toBe(true);
    expect(g.restrictedValue.maxFailedAttempts.value).toBe(6);
    expect(Object.keys(r.ProfileRestrictions as object)).toHaveLength(1);
  });
});

describe("apps (B-CMD-07/08/18/20/21/22)", () => {
  test("install -> lists/config/feedback -> remove; unmanaged removal is Error", async () => {
    const ctx = makeCtx(createSnapshot());
    const inst = await dispatchCommand(ctx, cmd("InstallApplication", {
      Identifier: "com.example.app", Configuration: { server: "https://x" }, ManagementFlags: 1,
    }));
    expect(inst.Status).toBe("Acknowledged"); expect(inst.State).toBe("Managed");
    const mal = await dispatchCommand(ctx, cmd("ManagedApplicationList", {}));
    const malMap = mal.ManagedApplicationList as Record<string, { Status: string; HasConfiguration: boolean; HasFeedback: boolean }>;
    expect(malMap["com.example.app"].Status).toBe("Managed");
    expect(malMap["com.example.app"].HasConfiguration).toBe(true);
    const cfg = await dispatchCommand(ctx, cmd("ManagedApplicationConfiguration", { Identifiers: ["com.example.app"] }));
    expect((cfg.ApplicationConfigurations as Record<string, unknown>)["com.example.app"]).toEqual({ server: "https://x" });
    const ial = await dispatchCommand(ctx, cmd("InstalledApplicationList", { ManagedAppsOnly: true, Items: ["Name", "Version"] }));
    const items = ial.InstalledApplicationList as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(["Identifier", "Name", "Version"]);
    ctx.snap.os.extra.appFeedback = { "com.example.app": { battery: 3 } };
    const fb = await dispatchCommand(ctx, cmd("ManagedApplicationFeedback", { Identifiers: ["com.example.app"], DeleteFeedback: true }));
    expect((fb.ManagedApplicationFeedback as Record<string, unknown>)["com.example.app"]).toEqual({ battery: 3 });
    const fb2 = await dispatchCommand(ctx, cmd("ManagedApplicationFeedback", { Identifiers: ["com.example.app"] }));
    expect(fb2.ManagedApplicationFeedback).toEqual({});
    expect((await dispatchCommand(ctx, cmd("RemoveApplication", { Identifier: "com.apple.mobilesafari" }))).Status).toBe("Error");
    expect((await dispatchCommand(ctx, cmd("RemoveApplication", { Identifier: "com.example.app" }))).Status).toBe("Acknowledged");
    expect((await dispatchCommand(ctx, cmd("RemoveApplication", { Identifier: "com.example.app" }))).Status).toBe("Error");
    expect((await dispatchCommand(ctx, cmd("InstallApplication", {}))).Status).toBe("CommandFormatError");
  });

  test("Settings ApplicationConfiguration item feeds ManagedApplicationConfiguration", async () => {
    const ctx = makeCtx(createSnapshot());
    await dispatchCommand(ctx, cmd("InstallApplication", { Identifier: "com.example.b" }));
    await dispatchCommand(ctx, cmd("Settings", { Settings: [{ Item: "ApplicationConfiguration", Identifier: "com.example.b", Configuration: { k: "v" } }] }));
    const cfg = await dispatchCommand(ctx, cmd("ManagedApplicationConfiguration", { Identifiers: ["com.example.b"] }));
    expect((cfg.ApplicationConfigurations as Record<string, unknown>)["com.example.b"]).toEqual({ k: "v" });
  });
});

describe("device control (B-CMD-27/28/29/31, B-CMD-13)", () => {
  test("DeviceLock locks + MessageResult; ClearPasscode checks UnlockToken", async () => {
    const ctx = makeCtx(createSnapshot());
    ctx.snap.passcodePresent = true;
    const lock = await dispatchCommand(ctx, cmd("DeviceLock", { Message: "Lost phone", PhoneNumber: "090" }));
    expect(lock.Status).toBe("Acknowledged"); expect(lock.MessageResult).toBe("Lost phone");
    expect(ctx.snap.lockState).toBe("locked");
    expect((await dispatchCommand(ctx, cmd("ClearPasscode", {}))).Status).toBe("CommandFormatError");
    expect((await dispatchCommand(ctx, cmd("ClearPasscode", { UnlockToken: Buffer.from("wrong") }))).Status).toBe("Error");
    expect(ctx.snap.passcodePresent).toBe(true);
    const ok = await dispatchCommand(ctx, cmd("ClearPasscode", { UnlockToken: Buffer.from("unlock-token-0123456789") }));
    expect(ok.Status).toBe("Acknowledged");
    expect(ctx.snap.passcodePresent).toBe(false);
    expect(ctx.snap.lockState).toBe("unlocked");
  });

  test("EraseDevice wipes to created, keeps UDID/serial, marks ReturnToService", async () => {
    const ctx = makeCtx(createSnapshot());
    const udid = ctx.snap.udid; const serial = ctx.snap.os.serialNumber;
    await dispatchCommand(ctx, cmd("InstallApplication", { Identifier: "com.example.app" }));
    const r = await dispatchCommand(ctx, cmd("EraseDevice", { ReturnToService: { Enabled: true } }));
    expect(r.Status).toBe("Acknowledged");
    expect(ctx.snap.state).toBe("created");
    expect(ctx.snap.udid).toBe(udid); expect(ctx.snap.os.serialNumber).toBe(serial);
    expect(ctx.snap.enrollment).toBeUndefined();
    expect(ctx.snap.os.extra.returnToServicePending).toBe(true);
  });

  test("Lost Mode gates DeviceLocation and PlayLostModeSound (supervised)", async () => {
    const ctx = makeCtx(createSnapshot({ supervised: true }));
    expect((await dispatchCommand(ctx, cmd("DeviceLocation"))).Status).toBe("Error");
    expect((await dispatchCommand(ctx, cmd("EnableLostMode", { Message: "lost" }))).Status).toBe("Acknowledged");
    const loc = await dispatchCommand(ctx, cmd("DeviceLocation"));
    expect(loc.Status).toBe("Acknowledged");
    expect(typeof loc.Latitude).toBe("number"); expect(loc.Timestamp).toBeInstanceOf(Date);
    expect((await dispatchCommand(ctx, cmd("PlayLostModeSound"))).Status).toBe("Acknowledged");
    await dispatchCommand(ctx, cmd("DisableLostMode"));
    expect((await dispatchCommand(ctx, cmd("PlayLostModeSound"))).Status).toBe("Error");
  });
});

describe("Settings + queries (B-CMD-36, B-CMD-03/05, provisioning B-CMD-06/17)", () => {
  test("Settings applies items, reports per-item errors, refeeds DeviceInformation", async () => {
    const ctx = makeCtx(createSnapshot());
    expect((await dispatchCommand(ctx, cmd("Settings", {}))).Status).toBe("CommandFormatError");
    const r = await dispatchCommand(ctx, cmd("Settings", {
      Settings: [
        { Item: "DeviceName", DeviceName: "Renamed iPhone" },
        { Item: "DataRoaming", Enabled: true },
        { Item: "NoSuchItem" },
        { Item: "MaximumResidentUsers", MaximumResidentUsers: 3 },
      ],
    }));
    expect(r.Status).toBe("Acknowledged");
    const items = r.Settings as Array<{ Item: string; Status: string }>;
    expect(items.map((i) => i.Status)).toEqual(["Acknowledged", "Acknowledged", "Error", "Error"]);
    const di = await dispatchCommand(ctx, cmd("DeviceInformation", { Queries: ["DeviceName", "DataRoamingEnabled"] }));
    expect(di.QueryResponses).toEqual({ DeviceName: "Renamed iPhone", DataRoamingEnabled: true });
  });

  test("SecurityInfo and CertificateList project state", async () => {
    const ctx = makeCtx(createSnapshot());
    ctx.snap.passcodePresent = true; ctx.snap.passcodeCompliant = true;
    ctx.snap.keychain = { identityUuid: "IDENT-1234", publicKeyPem: "PEM" };
    const si = await dispatchCommand(ctx, cmd("SecurityInfo"));
    const info = si.SecurityInfo as { PasscodePresent: boolean; ManagementStatus: { IsUserEnrollment: boolean } };
    expect(info.PasscodePresent).toBe(true);
    expect(info.ManagementStatus.IsUserEnrollment).toBe(false);
    const cl = await dispatchCommand(ctx, cmd("CertificateList", {}));
    const certs = cl.CertificateList as Array<{ CommonName: string; IsIdentity: boolean }>;
    expect(certs).toHaveLength(1); expect(certs[0].IsIdentity).toBe(true);
  });

  test("provisioning profile install/list/remove roundtrip", async () => {
    const ctx = makeCtx(createSnapshot());
    const prov = buildPlist({ UUID: "PROV-0001-0001-0001-0001", Name: "Dev Profile", ExpirationDate: new Date("2027-01-01T00:00:00Z") });
    expect((await dispatchCommand(ctx, cmd("InstallProvisioningProfile", {}))).Status).toBe("CommandFormatError");
    expect((await dispatchCommand(ctx, cmd("InstallProvisioningProfile", { ProvisioningProfile: prov }))).Status).toBe("Acknowledged");
    const list = await dispatchCommand(ctx, cmd("ProvisioningProfileList", {}));
    const entries = list.ProvisioningProfileList as Array<{ UUID: string; Name: string }>;
    expect(entries).toHaveLength(1); expect(entries[0].UUID).toBe("PROV-0001-0001-0001-0001"); expect(entries[0].Name).toBe("Dev Profile");
    expect((await dispatchCommand(ctx, cmd("RemoveProvisioningProfile", { UUID: "PROV-0001-0001-0001-0001" }))).Status).toBe("Acknowledged");
    expect((await dispatchCommand(ctx, cmd("RemoveProvisioningProfile", { UUID: "PROV-0001-0001-0001-0001" }))).Status).toBe("Error");
  });
});
