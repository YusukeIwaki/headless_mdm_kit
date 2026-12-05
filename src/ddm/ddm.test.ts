// DDM engine unit tests (BEHAVIOR §5: B-DDM-01..17, B-ERR-06/07/08).
// A fake CheckIn transport serves declarations in memory; asset/profile HTTP
// goes through an injected fetch. Run: bun test src/ddm
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createSnapshot } from "../device/factory.ts";
import { buildPlist } from "../plist/index.ts";
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { Declaration, DeclarationCategory } from "../contracts/ddm.ts";
import type { CheckInMessage, CheckInResponse } from "../contracts/mdm.ts";
import type { DeviceCtx } from "../mdm/context.ts";
import {
  buildStatusReport, handleDeclarativeManagementCommand, reevaluate, sendStatusReport, statusItemValue, validateDeclaration,
} from "./index.ts";

// --- fake server -------------------------------------------------------------
class FakeServer {
  decls: Declaration[] = [];
  calls: string[] = [];
  fetchCounts = new Map<string, number>();
  statusReports: Array<Record<string, unknown>> = [];
  failNextFetchFor = new Set<string>();
  statusHttp = 200;
  token(): string { return createHash("sha256").update(JSON.stringify(this.decls)).digest("hex").slice(0, 16); }
  categoryOf(d: Declaration): DeclarationCategory {
    if (d.Type.startsWith("com.apple.activation.")) return "Activations";
    if (d.Type.startsWith("com.apple.asset.")) return "Assets";
    if (d.Type.startsWith("com.apple.management.")) return "Management";
    return "Configurations";
  }
  async checkIn(msg: CheckInMessage): Promise<CheckInResponse> {
    const endpoint = String(msg.Endpoint ?? "");
    this.calls.push(endpoint);
    const json = (v: unknown, status = 200): CheckInResponse => ({ status, json: v, text: JSON.stringify(v) });
    if (endpoint === "tokens") return json({ SyncTokens: { DeclarationsToken: this.token(), Timestamp: "2026-01-01T00:00:00Z" } });
    if (endpoint === "declaration-items") {
      const out: Record<string, Array<{ Identifier: string; ServerToken: string }>> = { Activations: [], Configurations: [], Assets: [], Management: [] };
      for (const d of this.decls) out[this.categoryOf(d)].push({ Identifier: d.Identifier, ServerToken: d.ServerToken });
      return json({ Declarations: out, DeclarationsToken: this.token() });
    }
    const m = /^declaration\/(activation|asset|configuration|management)\/(.+)$/.exec(endpoint);
    if (m) {
      const id = m[2];
      this.fetchCounts.set(id, (this.fetchCounts.get(id) ?? 0) + 1);
      if (this.failNextFetchFor.delete(id)) return { status: 500, text: "boom" };
      const found = this.decls.find((d) => d.Identifier === id);
      return found ? json(found) : json({ error: "gone" }, 404);
    }
    if (endpoint === "status") {
      if (this.statusHttp !== 200) return { status: this.statusHttp, text: "" };
      const data = msg.Data as Uint8Array | undefined;
      if (data) this.statusReports.push(JSON.parse(Buffer.from(data).toString("utf8")));
      return { status: 200, text: "" };
    }
    return { status: 400, text: "" };
  }
}

function makeCtx(snap: DeviceSnapshot, server: FakeServer): DeviceCtx {
  return {
    snap,
    save() {},
    log() {},
    transport: () => ({ checkIn: (m) => server.checkIn(m), connect: async () => ({ status: 200, command: null }) }),
    enrollWithProfile: async () => { throw new Error("unused"); },
  };
}
function makeSnap(): DeviceSnapshot {
  const s = createSnapshot({ supervised: true });
  s.state = "enrolled";
  s.enrollment = {
    topic: "com.apple.mgmt.test", serverUrl: "https://mdm.example/connect", checkInUrl: "https://mdm.example/checkin",
    accessRights: 8191, signMessage: false, checkOutWhenRemoved: true, serverCapabilities: [],
    tokenHex: "aa".repeat(16), pushMagic: "magic-1", unlockTokenB64: "", profileIdentifier: "com.example.enroll",
  };
  return s;
}
const act = (id: string, configs: string[], extra: Record<string, unknown> = {}, token = "1"): Declaration =>
  ({ Type: "com.apple.activation.simple", Identifier: id, ServerToken: token, Payload: { StandardConfigurations: configs, ...extra } });

async function sync(snap: DeviceSnapshot, server: FakeServer, decls: Declaration[], fetchAsset?: (url: string) => Promise<Response>) {
  server.decls = decls;
  await handleDeclarativeManagementCommand(makeCtx(snap, server), undefined, fetchAsset ? { fetchAsset } : {});
}

// --- validation (B-DDM-05) -----------------------------------------------------
test("B-DDM-05 unknown type / unknown keys / missing required / unsupported platform", () => {
  expect(validateDeclaration({ Type: "com.example.what", Identifier: "x", ServerToken: "1", Payload: {} }, "Configurations", "18.2"))
    .toMatchObject({ valid: "invalid", reasons: [{ code: "Error.UnknownDeclarationType" }] });
  const unknownKey = validateDeclaration(
    { Type: "com.apple.configuration.passcode.settings", Identifier: "p", ServerToken: "1", Payload: { BogusKey: 1 } }, "Configurations", "18.2");
  expect(unknownKey.valid).toBe("invalid");
  expect(unknownKey.reasons.map((r) => r.code)).toContain("Error.UnknownPayloadKeys");
  const missing = validateDeclaration(act("a", []) as Declaration, "Activations", "18.2");
  expect(missing.valid).toBe("valid"); // empty StandardConfigurations is present
  const missing2 = validateDeclaration({ Type: "com.apple.activation.simple", Identifier: "a", ServerToken: "1", Payload: {} }, "Activations", "18.2");
  expect(missing2.reasons.map((r) => r.code)).toContain("Error.ConfigurationCannotBeDeserialized");
  // iOS "n/a" in the schema:
  expect(validateDeclaration({ Type: "com.apple.configuration.account.settings", Identifier: "x", ServerToken: "1", Payload: {} }, "Configurations", "18.2"))
    .toMatchObject({ valid: "invalid", reasons: [{ code: "Error.ConfigurationNotSupported" }] });
  // Requires a newer iOS than the simulated device runs:
  expect(validateDeclaration({ Type: "com.apple.configuration.accessibility.settings", Identifier: "x", ServerToken: "1", Payload: {} }, "Configurations", "18.2"))
    .toMatchObject({ valid: "invalid", reasons: [{ code: "Error.ConfigurationNotSupported" }] });
  expect(validateDeclaration({ Type: "com.apple.configuration.accessibility.settings", Identifier: "x", ServerToken: "1", Payload: {} }, "Configurations", "27.0").valid).toBe("valid");
  // Base-shape and category errors:
  expect(validateDeclaration({ Type: "com.apple.configuration.passcode.settings", Identifier: "", ServerToken: "1", Payload: {} }, "Configurations", "18.2"))
    .toMatchObject({ valid: "invalid", reasons: [{ code: "Error.InvalidPayload" }] });
  expect(validateDeclaration({ Type: "com.apple.configuration.passcode.settings", Identifier: "p", ServerToken: "1", Payload: {} }, "Assets", "18.2"))
    .toMatchObject({ valid: "invalid", reasons: [{ code: "Error.InvalidPayload" }] });
  const badDatetime = validateDeclaration(
    { Type: "com.apple.configuration.softwareupdate.enforcement.specific", Identifier: "su", ServerToken: "1", Payload: { TargetOSVersion: "18.3", TargetLocalDateTime: "tomorrow" } },
    "Configurations", "18.2");
  expect(badDatetime.valid).toBe("invalid");
});

// --- sync (B-DDM-01/02/03) ------------------------------------------------------
const demoDecls = (): Declaration[] => [
  { Type: "com.apple.configuration.passcode.settings", Identifier: "pc", ServerToken: "1", Payload: { MinimumLength: 6 } },
  { Type: "com.apple.configuration.app.managed", Identifier: "app", ServerToken: "1", Payload: { BundleID: "com.example.demo", InstallBehavior: { Install: "Required" } } },
  { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "subs", ServerToken: "1", Payload: { StatusItems: [{ Name: "passcode.is-present" }, { Name: "app.managed.list" }] } },
  act("act", ["pc", "app", "subs"]),
  { Type: "com.apple.management.organization-info", Identifier: "org", ServerToken: "1", Payload: { Name: "Org" } },
];

test("B-DDM-02/03 sync fetches all, then skips on unchanged token, then fetches only the changed one", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  await sync(snap, server, demoDecls());
  expect(snap.ddmEnabled).toBe(true);
  expect(Object.keys(snap.ddm.declarations).length).toBe(5);
  expect([...server.fetchCounts.values()].reduce((a, b) => a + b, 0)).toBe(5);
  expect(snap.apps.some((a) => a.identifier === "com.example.demo" && a.managed)).toBe(true);
  expect(server.statusReports.length).toBeGreaterThan(0);
  const declStatus = ((server.statusReports[0].StatusItems as Record<string, Record<string, unknown>>)["management"]["declarations"]) as Record<string, Array<{ active: boolean; valid: string }>>;
  expect(declStatus["configurations"].every((c) => c.active && c.valid === "valid")).toBe(true);

  // Unchanged DeclarationsToken: no manifest fetch, no declaration fetch.
  const callsBefore = server.calls.length;
  await sync(snap, server, demoDecls());
  expect(server.calls.slice(callsBefore)).toEqual(["tokens"]);

  // One ServerToken bump: manifest again, but only that declaration is fetched.
  const changed = demoDecls();
  changed[0] = { ...changed[0], ServerToken: "2", Payload: { MinimumLength: 4 } };
  server.fetchCounts.clear();
  await sync(snap, server, changed);
  expect([...server.fetchCounts.entries()]).toEqual([["pc", 1]]);
  expect(snap.ddm.declarations["pc"].declaration.Payload).toEqual({ MinimumLength: 4 });
});

test("B-DDM-03 manifest removal un-applies; 404 deletes; failed fetch keeps old sync token", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  await sync(snap, server, demoDecls());
  // Remove the app declaration (and its activation reference) server-side.
  const withoutApp = demoDecls().filter((d) => d.Identifier !== "app");
  withoutApp[2] = act("act", ["pc", "subs"], {}, "2");
  await sync(snap, server, withoutApp);
  expect(snap.ddm.declarations["app"]).toBeUndefined();
  expect(snap.apps.some((a) => a.identifier === "com.example.demo")).toBe(false); // Required app un-applied

  // Manifest entry whose declaration 404s (advertised, then gone): fabricate by hand.
  const ghost: Declaration = { Type: "com.apple.configuration.passcode.settings", Identifier: "ghost", ServerToken: "1", Payload: {} };
  // Local copy is an older revision, so the sync must fetch — and the fetch 404s.
  snap.ddm.declarations["ghost"] = { category: "Configurations", declaration: { ...ghost, ServerToken: "0" }, active: false, valid: "valid", reasons: [] };
  const withGhostManifest = [...withoutApp];
  server.decls = withGhostManifest;
  // Make the manifest contain "ghost" by adding then removing the declaration mid-flight:
  const origCheckIn = server.checkIn.bind(server);
  let ghostArmed = true;
  const ctx = makeCtx(snap, server);
  ctx.transport = () => ({
    checkIn: async (m) => {
      if (String(m.Endpoint) === "declaration-items" && ghostArmed) {
        server.decls = [...withGhostManifest, ghost];
        const r = await origCheckIn(m);
        server.decls = withGhostManifest; // declaration fetch will 404
        return r;
      }
      return origCheckIn(m);
    },
    connect: async () => ({ status: 200, command: null }),
  });
  snap.ddm.declarationsToken = "stale";
  await handleDeclarativeManagementCommand(ctx);
  ghostArmed = false;
  expect(snap.ddm.declarations["ghost"]).toBeUndefined();

  // 500 on declaration fetch: token must not advance, retry fetches it next time.
  const bump = demoDecls();
  bump[0] = { ...bump[0], ServerToken: "99", Payload: { MinimumLength: 3 } };
  const tokBefore = snap.ddm.declarationsToken;
  server.failNextFetchFor.add("pc");
  await sync(snap, server, bump);
  expect(snap.ddm.declarationsToken).toBe(tokBefore);
  await sync(snap, server, bump);
  expect(snap.ddm.declarations["pc"].declaration.ServerToken).toBe("99");
  expect(snap.ddm.declarationsToken).not.toBe(tokBefore);
});

test("B-DDM-02 command Data (TokensResponse) is used without a tokens call; malformed Data falls back", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  server.decls = demoDecls();
  const tokens = { SyncTokens: { DeclarationsToken: server.token(), Timestamp: "2026-01-01T00:00:00Z" } };
  await handleDeclarativeManagementCommand(makeCtx(snap, server), new Uint8Array(Buffer.from(JSON.stringify(tokens))));
  expect(server.calls).not.toContain("tokens");
  expect(Object.keys(snap.ddm.declarations).length).toBe(5);

  const snap2 = makeSnap(); const server2 = new FakeServer();
  server2.decls = demoDecls();
  await handleDeclarativeManagementCommand(makeCtx(snap2, server2), new Uint8Array(Buffer.from("not-json")));
  expect(server2.calls).toContain("tokens");
  expect(Object.keys(snap2.ddm.declarations).length).toBe(5);
});

// --- activations / predicates / reasons (B-DDM-05/06/07/17) ----------------------
test("B-DDM-07/17 predicate gates activation and re-evaluates on state change", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.app.managed", Identifier: "app", ServerToken: "1", Payload: { BundleID: "com.example.gated", InstallBehavior: { Install: "Required" } } },
    act("act", ["app"], { Predicate: "@status(device.operating-system.version) >= '19.0'" }),
  ];
  await sync(snap, server, decls);
  expect(snap.ddm.declarations["act"].active).toBe(false);
  expect(snap.ddm.declarations["act"].reasons.map((r) => r.code)).toContain("Info.Predicate");
  expect(snap.ddm.declarations["app"].active).toBe(false);
  expect(snap.apps.some((a) => a.identifier === "com.example.gated")).toBe(false);
  // Simulated OS update (console set-os-version path calls reevaluate):
  snap.os.osVersion = "19.0";
  reevaluate(makeCtx(snap, server));
  expect(snap.ddm.declarations["act"].active).toBe(true);
  expect(snap.ddm.declarations["app"].active).toBe(true);
  expect(snap.apps.some((a) => a.identifier === "com.example.gated")).toBe(true);
});

test("B-DDM-05/06 predicate parse error, missing config, unreferenced config reasons; one bad config does not block others", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.passcode.settings", Identifier: "good", ServerToken: "1", Payload: { MinimumLength: 4 } },
    { Type: "com.apple.configuration.passcode.settings", Identifier: "badact", ServerToken: "1", Payload: { MinimumLength: 4 } },
    { Type: "com.apple.configuration.passcode.settings", Identifier: "orphan", ServerToken: "1", Payload: {} },
    act("ok", ["good", "missing-one"]),
    act("broken", ["badact"], { Predicate: "@status(device.model.family) === 'iPhone'" }),
  ];
  await sync(snap, server, decls);
  expect(snap.ddm.declarations["broken"].valid).toBe("invalid");
  expect(snap.ddm.declarations["broken"].reasons.map((r) => r.code)).toContain("Error.UnableToParsePredicate");
  expect(snap.ddm.declarations["badact"].active).toBe(false);
  expect(snap.ddm.declarations["badact"].reasons.map((r) => r.code)).toContain("Error.ActivationFailed");
  expect(snap.ddm.declarations["ok"].reasons.map((r) => r.code)).toContain("Error.MissingConfigurations");
  expect(snap.ddm.declarations["good"].active).toBe(true); // B-DDM-06: others still apply
  expect(snap.ddm.declarations["orphan"].active).toBe(false);
  expect(snap.ddm.declarations["orphan"].reasons.map((r) => r.code)).toContain("Info.NotReferencedByActivation");
});

test("B-DDM-09 passcode combined policy drives passcode.is-compliant (simulated 6-digit passcode)", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  snap.passcodePresent = true;
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.passcode.settings", Identifier: "p1", ServerToken: "1", Payload: { MinimumLength: 4 } },
    { Type: "com.apple.configuration.passcode.settings", Identifier: "p2", ServerToken: "1", Payload: { MinimumLength: 8 } },
    act("act", ["p1", "p2"]),
  ];
  await sync(snap, server, decls);
  expect(snap.ddm.effective["p1"].MinimumLength).toBe(8); // combined: number-max, same effective for both
  expect(snap.ddm.effective["p2"].MinimumLength).toBe(8);
  expect(snap.passcodeCompliant).toBe(false); // 6 < 8
  expect(statusItemValue(snap, "passcode.is-compliant")).toBe(false);
  const relax = decls.map((d) => d.Identifier === "p2" ? { ...d, ServerToken: "2", Payload: { MinimumLength: 6 } } : d);
  await sync(snap, server, relax);
  expect(snap.passcodeCompliant).toBe(true);
  const complex = relax.map((d) => d.Identifier === "p2" ? { ...d, ServerToken: "3", Payload: { MinimumLength: 6, RequireComplexPasscode: true } } : d);
  await sync(snap, server, complex);
  expect(snap.passcodeCompliant).toBe(false); // numeric sim passcode is not complex
  snap.passcodePresent = false;
  reevaluate(makeCtx(snap, server));
  expect(snap.passcodeCompliant).toBe(false); // policy present -> passcode implicitly required
});

test("B-DDM-09 app.managed Required/Optional states, duplicate detection, subscriptions union", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.app.managed", Identifier: "a1", ServerToken: "1", Payload: { BundleID: "com.example.req", InstallBehavior: { Install: "Required" } } },
    { Type: "com.apple.configuration.app.managed", Identifier: "a2", ServerToken: "1", Payload: { BundleID: "com.example.opt", InstallBehavior: { Install: "Optional" } } },
    { Type: "com.apple.configuration.app.managed", Identifier: "a3", ServerToken: "1", Payload: { BundleID: "com.example.req", InstallBehavior: { Install: "Required" } } },
    { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "s1", ServerToken: "1", Payload: { StatusItems: [{ Name: "app.managed.list" }] } },
    { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "s2", ServerToken: "1", Payload: { StatusItems: [{ Name: "passcode.is-present" }, { Name: "app.managed.list" }] } },
    act("act", ["a1", "a2", "a3", "s1", "s2"]),
  ];
  await sync(snap, server, decls);
  const list = statusItemValue(snap, "app.managed.list") as Array<Record<string, unknown>>;
  expect(list).toEqual([
    { identifier: "com.example.opt", "declaration-identifier": "a2", state: "optional" },
    { identifier: "com.example.req", "declaration-identifier": "a1", name: "req", version: "1.0", "short-version": "1.0", state: "managed" },
  ]);
  expect(snap.apps.some((a) => a.identifier === "com.example.opt")).toBe(false); // Optional: not installed
  expect(snap.ddm.declarations["a3"].active).toBe(false);
  expect(snap.ddm.declarations["a3"].reasons.map((r) => r.code)).toContain("Error.DuplicateConfiguredApp");
  expect([...snap.ddm.subscriptions].sort()).toEqual(["app.managed.list", "passcode.is-present"]);
});

test("B-DDM-08 apply:single arbitration (watch.enrollment, generic)", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.watch.enrollment", Identifier: "w1", ServerToken: "1", Payload: { EnrollmentProfileURL: "https://example.com/a" } },
    { Type: "com.apple.configuration.watch.enrollment", Identifier: "w2", ServerToken: "1", Payload: { EnrollmentProfileURL: "https://example.com/b" } },
    act("act", ["w1", "w2"]),
  ];
  await sync(snap, server, decls);
  expect(snap.ddm.declarations["w1"].active).toBe(true);
  expect(snap.ddm.declarations["w2"].active).toBe(false);
  expect(snap.ddm.declarations["w2"].reasons.map((r) => r.code)).toContain("Error.ConfigurationCannotBeApplied");
  expect(snap.ddm.effective["w1"]).toEqual({ EnrollmentProfileURL: "https://example.com/a" }); // generic store (B-DDM-10)
});

// --- status channel (B-DDM-13/14/15/16, B-ERR-06/08) ----------------------------
test("B-DDM-13/14/16 report nesting, implicit items, unknown item error, diff-only sending, resend after failure", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  snap.passcodePresent = true; snap.passcodeCompliant = true;
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "subs", ServerToken: "1",
      Payload: { StatusItems: [{ Name: "passcode.is-present" }, { Name: "device.operating-system.version" }, { Name: "nosuch.item" }] } },
    act("act", ["subs"]),
  ];
  await sync(snap, server, decls);
  const first = server.statusReports[server.statusReports.length - 1];
  const items = first.StatusItems as Record<string, Record<string, unknown>>;
  expect(items["passcode"]["is-present"]).toBe(true);
  expect((items["device"]["operating-system"] as Record<string, unknown>)["version"]).toBe("18.2");
  expect(items["management"]["declarations"]).toBeDefined(); // implicit
  expect(items["management"]["client-capabilities"]).toBeDefined(); // implicit
  expect((first.Errors as Array<{ StatusItem: string }>).map((e) => e.StatusItem)).toContain("nosuch.item");

  // No state change -> no report.
  const before = server.statusReports.length;
  await sendStatusReport(makeCtx(snap, server));
  expect(server.statusReports.length).toBe(before);

  // Change one item -> only the changed branch is sent (plus declarations if they changed).
  snap.passcodePresent = false;
  const built = buildStatusReport(snap);
  expect(built.changed).toBe(true);
  expect((built.report.StatusItems as Record<string, Record<string, unknown>>)["passcode"]["is-present"]).toBe(false);
  expect((built.report.StatusItems as Record<string, unknown>)["device"]).toBeUndefined();

  // Failed send keeps lastStatusSent, so the diff is retried (B-ERR-06).
  const lastSentBefore = JSON.stringify(snap.ddm.lastStatusSent);
  server.statusHttp = 500;
  await sendStatusReport(makeCtx(snap, server));
  expect(JSON.stringify(snap.ddm.lastStatusSent)).toBe(lastSentBefore);
  server.statusHttp = 200;
  await sendStatusReport(makeCtx(snap, server));
  expect(JSON.stringify(snap.ddm.lastStatusSent)).not.toBe(lastSentBefore);
  const retry = server.statusReports[server.statusReports.length - 1];
  expect(((retry.StatusItems as Record<string, Record<string, unknown>>)["passcode"] ?? {})["is-present"]).toBe(false);

  // Full report carries everything and stamps the timestamp.
  await sendStatusReport(makeCtx(snap, server), { full: true });
  const full = server.statusReports[server.statusReports.length - 1];
  expect(full.FullReport).toBe(true);
  expect(((full.StatusItems as Record<string, Record<string, unknown>>)["device"]["operating-system"] as Record<string, unknown>)["version"]).toBe("18.2");
  expect(snap.ddm.lastFullReportAt).toBeDefined();
});

test("B-DDM-13 array items diff with _removed tombstones", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  await sync(snap, server, demoDecls()); // demo app managed + app.managed.list subscribed
  // Remove the app declaration; the next incremental report must tombstone it.
  const withoutApp = demoDecls().filter((d) => d.Identifier !== "app");
  withoutApp[2] = act("act", ["pc", "subs"], {}, "2");
  const before = server.statusReports.length;
  await sync(snap, server, withoutApp);
  const reports = server.statusReports.slice(before);
  const allItems = reports.map((r) => r.StatusItems as Record<string, Record<string, unknown>>);
  const tombstoned = allItems.some((it) => {
    const list = (it["app"]?.["managed"] as Record<string, unknown> | undefined)?.["list"] as Array<Record<string, unknown>> | undefined;
    return list?.some((x) => x.identifier === "com.example.demo" && x._removed === true);
  });
  expect(tombstoned).toBe(true);
});

// --- software update (B-DDM-09/16) ------------------------------------------------
test("B-DDM-09 softwareupdate.enforcement.specific: pending before deadline, OS switch at deadline", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const future: Declaration[] = [
    { Type: "com.apple.configuration.softwareupdate.enforcement.specific", Identifier: "su", ServerToken: "1",
      Payload: { TargetOSVersion: "18.3", TargetBuildVersion: "22D63", TargetLocalDateTime: "2999-01-01T00:00:00" } },
    { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "subs", ServerToken: "1",
      Payload: { StatusItems: [{ Name: "softwareupdate.install-state" }, { Name: "softwareupdate.pending-version" }] } },
    act("act", ["su", "subs"]),
  ];
  await sync(snap, server, future);
  expect(snap.os.osVersion).toBe("18.2");
  expect(statusItemValue(snap, "softwareupdate.install-state")).toBe("prepared");
  expect(statusItemValue(snap, "softwareupdate.pending-version"))
    .toEqual({ "os-version": "18.3", "build-version": "22D63", "target-local-date-time": "2999-01-01T00:00:00" });
  const last = server.statusReports[server.statusReports.length - 1];
  expect(((last.StatusItems as Record<string, Record<string, unknown>>)["softwareupdate"] ?? {})["install-state"]).toBe("prepared");

  const due = future.map((d) => d.Identifier === "su"
    ? { ...d, ServerToken: "2", Payload: { TargetOSVersion: "18.3", TargetBuildVersion: "22D63", TargetLocalDateTime: "2000-01-01T00:00:00" } } : d);
  await sync(snap, server, due);
  expect(snap.os.osVersion).toBe("18.3");
  expect(snap.os.buildVersion).toBe("22D63");
  expect(statusItemValue(snap, "softwareupdate.install-state")).toBe("none");
  expect((statusItemValue(snap, "softwareupdate.pending-version") as Record<string, string>)["os-version"]).toBe("");
});

// --- assets (B-DDM-11) + management.test echo -------------------------------------
function dataAsset(id: string, body: string, opts: { badHash?: boolean; size?: number } = {}): Declaration {
  const bytes = Buffer.from(body);
  return {
    Type: "com.apple.asset.data", Identifier: id, ServerToken: "1",
    Payload: { Reference: { DataURL: `https://assets.example/${id}`, Size: opts.size ?? bytes.length, "Hash-SHA-256": opts.badHash ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex") } },
  };
}
const fetchBody = (bodies: Record<string, string>) => async (url: string): Promise<Response> => {
  const b = bodies[url];
  return b === undefined ? new Response("nope", { status: 404 }) : new Response(b, { headers: { "Content-Type": "text/plain" } });
};

test("B-DDM-11/09 asset download+verify feeds management.test echo; asset activates with its configuration", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    dataAsset("echo-asset", "hello-from-asset"),
    { Type: "com.apple.configuration.management.test", Identifier: "t1", ServerToken: "1", Payload: { Echo: "inline", EchoDataAssetReference: "echo-asset" } },
    dataAsset("orphan-asset", "x"),
    act("act", ["t1"]),
  ];
  await sync(snap, server, decls, fetchBody({ "https://assets.example/echo-asset": "hello-from-asset", "https://assets.example/orphan-asset": "x" }));
  expect(snap.ddm.declarations["echo-asset"].active).toBe(true);
  expect(snap.ddm.declarations["t1"].reasons).toContainEqual({ code: "Installed", description: "hello-from-asset" });
  expect(statusItemValue(snap, "test.string-value")).toBe("hello-from-asset");
  expect(snap.ddm.declarations["orphan-asset"].active).toBe(false);
  expect(snap.ddm.declarations["orphan-asset"].reasons.map((r) => r.code)).toContain("Info.NotReferencedByConfiguration");
});

test("B-DDM-11 verification/download failures and missing assets block the referencing configuration", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const decls: Declaration[] = [
    dataAsset("bad-hash", "hello", { badHash: true }),
    { Type: "com.apple.configuration.management.test", Identifier: "t-verified", ServerToken: "1", Payload: { Echo: "x", EchoDataAssetReference: "bad-hash" } },
    { Type: "com.apple.configuration.management.test", Identifier: "t-missing", ServerToken: "1", Payload: { Echo: "x", EchoDataAssetReference: "no-such-asset" } },
    dataAsset("gone", "hello"),
    { Type: "com.apple.configuration.management.test", Identifier: "t-gone", ServerToken: "1", Payload: { Echo: "x", EchoDataAssetReference: "gone" } },
    act("act", ["t-verified", "t-missing", "t-gone"]),
  ];
  await sync(snap, server, decls, fetchBody({ "https://assets.example/bad-hash": "hello" })); // "gone" -> 404
  expect(snap.ddm.declarations["bad-hash"].reasons.map((r) => r.code)).toContain("Error.AssetCannotBeVerified");
  expect(snap.ddm.declarations["gone"].reasons.map((r) => r.code)).toContain("Error.AssetCannotBeDownloaded");
  expect(snap.ddm.declarations["t-verified"].active).toBe(false);
  expect(snap.ddm.declarations["t-verified"].reasons.map((r) => r.code)).toContain("Error.ConfigurationCannotBeApplied");
  expect(snap.ddm.declarations["t-gone"].active).toBe(false);
  expect(snap.ddm.declarations["t-missing"].active).toBe(false);
  expect(snap.ddm.declarations["t-missing"].reasons.map((r) => r.code)).toContain("Error.MissingAssets");
});

// --- legacy profiles (B-DDM-09) ------------------------------------------------------
function legacyProfileBytes(identifier: string, uuid: string, payloadType = "com.apple.wifi.managed"): Uint8Array {
  return buildPlist({
    PayloadType: "Configuration", PayloadVersion: 1, PayloadIdentifier: identifier, PayloadUUID: uuid,
    PayloadDisplayName: "Legacy Wi-Fi",
    PayloadContent: [{
      PayloadType: payloadType, PayloadVersion: 1, PayloadIdentifier: `${identifier}.wifi`,
      PayloadUUID: "11111111-1111-1111-1111-111111111111", SSID_STR: "CorpNet",
    }],
  });
}

test("B-DDM-09 legacy installs a fetched profile and removes it with the declaration", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const bytes = legacyProfileBytes("com.example.legacywifi", "22222222-2222-2222-2222-222222222222");
  const decls: Declaration[] = [
    { Type: "com.apple.configuration.legacy", Identifier: "leg", ServerToken: "1", Payload: { ProfileURL: "https://mdm.example/wifi.mobileconfig" } },
    act("act", ["leg"]),
  ];
  const doFetch = async () => new Response(bytes as BodyInit, { headers: { "Content-Type": "application/x-apple-aspen-config" } });
  await sync(snap, server, decls, doFetch);
  expect(snap.ddm.declarations["leg"].active).toBe(true);
  const prof = snap.profiles.find((p) => p.payloadIdentifier === "com.example.legacywifi");
  expect(prof?.source).toBe("mdm");
  expect(prof?.payloads[0].type).toBe("com.apple.wifi.managed");
  // Declaration goes away -> profile goes away.
  await sync(snap, server, [act("act", [], {}, "2")], doFetch);
  expect(snap.profiles.some((p) => p.payloadIdentifier === "com.example.legacywifi")).toBe(false);
});

test("B-DDM-09 legacy rejects MDM-payload profiles and refuses structural-mismatch takeovers", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  const mdmBytes = legacyProfileBytes("com.example.badmdm", "33333333-3333-3333-3333-333333333333", "com.apple.mdm");
  const doFetch = async () => new Response(mdmBytes as BodyInit);
  await sync(snap, server, [
    { Type: "com.apple.configuration.legacy", Identifier: "leg", ServerToken: "1", Payload: { ProfileURL: "https://mdm.example/x" } },
    act("act", ["leg"]),
  ], doFetch);
  expect(snap.ddm.declarations["leg"].valid).toBe("invalid");
  expect(snap.ddm.declarations["leg"].reasons.map((r) => r.code)).toContain("Error.ConfigurationIsInvalid");
  expect(snap.profiles.some((p) => p.payloadIdentifier === "com.example.badmdm")).toBe(false);

  // Takeover mismatch: an MDM-installed profile with the same PayloadIdentifier
  // but a different PayloadUUID must not be silently replaced.
  const snap2 = makeSnap(); const server2 = new FakeServer();
  snap2.profiles.push({
    payloadIdentifier: "com.example.takeover", payloadUuid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
    removalDisallowed: false, isEncrypted: false, source: "mdm", rawB64: "",
    payloads: [{ type: "com.apple.wifi.managed", identifier: "com.example.takeover.wifi", uuid: "11111111-1111-1111-1111-111111111111", summary: {} }],
  });
  const other = legacyProfileBytes("com.example.takeover", "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB");
  await sync(snap2, server2, [
    { Type: "com.apple.configuration.legacy", Identifier: "leg", ServerToken: "1", Payload: { ProfileURL: "https://mdm.example/y" } },
    act("act", ["leg"]),
  ], async () => new Response(other as BodyInit));
  expect(snap2.ddm.declarations["leg"].valid).toBe("invalid");
  expect(snap2.profiles.find((p) => p.payloadIdentifier === "com.example.takeover")?.payloadUuid).toBe("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
});

test("B-DDM-09 legacy.interactive is offered, never auto-installed", async () => {
  const snap = makeSnap(); const server = new FakeServer();
  await sync(snap, server, [
    { Type: "com.apple.configuration.legacy.interactive", Identifier: "legi", ServerToken: "1", Payload: { ProfileURL: "https://mdm.example/z", VisibleName: "Optional Wi-Fi" } },
    act("act", ["legi"]),
  ]);
  expect(snap.ddm.declarations["legi"].active).toBe(true);
  expect(snap.ddm.effective["legi"].VisibleName).toBe("Optional Wi-Fi");
  expect(snap.profiles.length).toBe(0);
});

test("B-DDM-14/16 client-capabilities tracks the simulated OS version", async () => {
  const snap = makeSnap();
  const caps = statusItemValue(snap, "management.client-capabilities") as Record<string, never>;
  const payloads = caps["supported-payloads"] as Record<string, never>;
  const configs = (payloads["declarations"] as Record<string, string[]>)["configurations"];
  expect(configs).toContain("com.apple.configuration.passcode.settings"); // iOS 15+
  expect(configs).not.toContain("com.apple.configuration.accessibility.settings"); // iOS 27+
  expect(configs).not.toContain("com.apple.configuration.package"); // iOS n/a
  expect(payloads["status-items"] as unknown as string[]).toContain("app.managed.list");
  expect(statusItemValue(snap, "mdm.enrollment-type")).toBe("supervised");
  expect(statusItemValue(snap, "account.list.mail.incoming")).toEqual([]);
  expect(statusItemValue(snap, "content-cache.status")).toBeUndefined(); // no provider -> Errors path
});
