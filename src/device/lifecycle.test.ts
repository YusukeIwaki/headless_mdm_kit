// Unit tests for device lifecycle: state machine, power/sleep transitions,
// enroll/unenroll, restore normalization (ARCH §3/§4/§6.3, BEHAVIOR §1/§6).
// Run: bun test src/device
import { afterAll, describe, expect, test } from "bun:test";
import { loadConfig } from "../config.ts";
import type { DeviceSnapshot, MdmEnrollment } from "../contracts/device.ts";
import { Semaphore, StreamBus } from "../core/index.ts";
import { makeRepos, Persistence, type Repos } from "../persistence/index.ts";
import { buildPlist, parsePlist } from "../plist/index.ts";
import { createSnapshot } from "./factory.ts";
import { DeviceActor, DeviceRegistry, type DeviceDeps } from "./index.ts";
import { applyPowerOn, applyRestart, canReceivePush, heldReason, normalizeOnRestore, sleepState } from "./lifecycle.ts";

// --- fake MDM server ---------------------------------------------------------
interface FakeMdm {
  base: string;
  checkins: Array<Record<string, unknown>>;
  connects: Array<Record<string, unknown>>;
  opts: { authenticateStatus: number; tokenUpdateStatus: number; connectDelayMs: number; connectStatus: number };
  onCheckOut?: () => void;
  reset(): void;
}
function startFakeMdm(): FakeMdm {
  const fake: FakeMdm = {
    base: "", checkins: [], connects: [],
    opts: { authenticateStatus: 200, tokenUpdateStatus: 200, connectDelayMs: 0, connectStatus: 200 },
    reset() { fake.checkins = []; fake.connects = []; fake.opts = { authenticateStatus: 200, tokenUpdateStatus: 200, connectDelayMs: 0, connectStatus: 200 }; fake.onCheckOut = undefined; },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const msg = parsePlist(new Uint8Array(await req.arrayBuffer())) as Record<string, unknown>;
      if (url.pathname === "/checkin") {
        fake.checkins.push(msg);
        if (msg.MessageType === "CheckOut") fake.onCheckOut?.();
        const status = msg.MessageType === "Authenticate" ? fake.opts.authenticateStatus
          : msg.MessageType === "TokenUpdate" ? fake.opts.tokenUpdateStatus : 200;
        return new Response("", { status });
      }
      if (url.pathname === "/connect") {
        if (fake.opts.connectDelayMs > 0) await new Promise((r) => setTimeout(r, fake.opts.connectDelayMs));
        fake.connects.push(msg);
        return new Response("", { status: fake.opts.connectStatus });
      }
      return new Response("not found", { status: 404 });
    },
  });
  fake.base = `http://127.0.0.1:${server.port}`;
  afterAll(() => server.stop(true));
  return fake;
}
const mdm = startFakeMdm();

function enrollProfile(opts: { topic?: string; checkOutWhenRemoved?: boolean; removalDisallowed?: boolean } = {}): Uint8Array {
  const identityUuid = crypto.randomUUID().toUpperCase();
  return buildPlist({
    PayloadType: "Configuration", PayloadVersion: 1,
    PayloadIdentifier: "com.example.test.enroll", PayloadUUID: crypto.randomUUID().toUpperCase(),
    ...(opts.removalDisallowed ? { PayloadRemovalDisallowed: true } : {}),
    PayloadContent: [
      { PayloadType: "com.apple.security.scep", PayloadVersion: 1, PayloadIdentifier: "com.example.test.enroll.scep", PayloadUUID: identityUuid, PayloadContent: { URL: `${mdm.base}/scep`, Name: "TESTCA" } },
      {
        PayloadType: "com.apple.mdm", PayloadVersion: 1, PayloadIdentifier: "com.example.test.enroll.mdm", PayloadUUID: crypto.randomUUID().toUpperCase(),
        IdentityCertificateUUID: identityUuid, Topic: opts.topic ?? "com.apple.mgmt.External.test",
        ServerURL: `${mdm.base}/connect`, CheckInURL: `${mdm.base}/checkin`,
        AccessRights: 8191, SignMessage: false, CheckOutWhenRemoved: opts.checkOutWhenRemoved ?? true,
      },
    ],
  });
}

interface Harness {
  repos: Repos; registry: DeviceRegistry; deps: DeviceDeps;
  scheduled: Array<{ udid: string; timerId: string; fireAt: number }>;
  cancelled: string[]; deliveredPushFor: string[];
  close(): void;
}
function harness(existing?: { repos: Repos; close(): void }): Harness {
  const persistence = existing ? undefined : new Persistence(":memory:");
  const repos = existing?.repos ?? makeRepos(persistence!);
  const scheduled: Harness["scheduled"] = [];
  const cancelled: string[] = [];
  const deliveredPushFor: string[] = [];
  let registry: DeviceRegistry;
  const deps: DeviceDeps = {
    repos, semaphore: new Semaphore(8), stream: new StreamBus(), config: loadConfig({}),
    scheduleTimer: (udid, timerId, fireAt) => { scheduled.push({ udid, timerId, fireAt }); },
    cancelTimer: (timerId) => { cancelled.push(timerId); },
    onEnrollmentChanged: (snap) => registry.indexEnrollment(snap),
    deliverPendingPush: (udid) => { deliveredPushFor.push(udid); },
  };
  registry = new DeviceRegistry(deps);
  return { repos, registry, deps, scheduled, cancelled, deliveredPushFor, close: existing?.close ?? (() => persistence!.close()) };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timeout"); await sleep(10); }
}
const eventKinds = (h: Harness, udid: string): string[] => h.repos.events.list(udid, 200).map((e) => e.kind);

function fakeEnrollment(over: Partial<MdmEnrollment> = {}): MdmEnrollment {
  return {
    topic: "com.apple.mgmt.External.test", serverUrl: `${mdm.base}/connect`, checkInUrl: `${mdm.base}/checkin`,
    accessRights: 8191, signMessage: false, checkOutWhenRemoved: true, serverCapabilities: [],
    tokenHex: "ab".repeat(32), pushMagic: "MAGIC-1", unlockTokenB64: "", profileIdentifier: "com.example.test.enroll",
    ...over,
  };
}

describe("pure lifecycle helpers", () => {
  test("reachability matrix: only enrolled + powered on can receive a push; asleep still can", () => {
    const s = createSnapshot();
    expect(canReceivePush(s)).toBe(false); // created, no enrollment
    s.enrollment = fakeEnrollment();
    expect(canReceivePush(s)).toBe(false); // enrollment present but state still created
    s.state = "enrolling";
    expect(canReceivePush(s)).toBe(false);
    s.state = "enrolled";
    expect(canReceivePush(s)).toBe(true);
    s.lockState = "locked";
    expect(canReceivePush(s)).toBe(true); // asleep: daemon wakes on push
    expect(sleepState(s)).toBe("asleep");
    s.lockState = "locked-before-first-unlock";
    expect(canReceivePush(s)).toBe(true);
    expect(sleepState(s)).toBe("before-first-unlock");
    s.power = "restarting";
    expect(canReceivePush(s)).toBe(false);
    expect(heldReason(s)).toBe("held-restarting");
    s.power = "off";
    expect(canReceivePush(s)).toBe(false);
    expect(sleepState(s)).toBe("off");
    expect(heldReason(s)).toBe("held-power-off");
  });

  test("power-on / restart land in before-first-unlock (B-ST-04)", () => {
    const s = createSnapshot();
    s.power = "off"; s.lockState = "unlocked";
    applyPowerOn(s);
    expect(s.power as string).toBe("on");
    expect(s.lockState as string).toBe("locked-before-first-unlock");
    s.lockState = "unlocked";
    applyRestart(s);
    expect(s.lockState as string).toBe("locked-before-first-unlock");
  });

  test("normalizeOnRestore repairs every mid-transition crash state", () => {
    const mk = (mut: (s: DeviceSnapshot) => void): DeviceSnapshot => { const s = createSnapshot(); mut(s); return s; };
    // killed mid-enroll -> rolled back, token reported for push cleanup
    let s = mk((x) => { x.state = "enrolling"; x.enrollment = fakeEnrollment(); });
    let n = normalizeOnRestore(s);
    expect(n.repairs).toContain("enroll-rolled-back");
    expect(n.clearedTokenHex).toBe("ab".repeat(32));
    expect(s.state).toBe("created");
    expect(s.enrollment).toBeUndefined();
    // killed mid-unenroll -> finished locally (no CheckOut resend)
    s = mk((x) => {
      x.state = "unenrolling"; x.enrollment = fakeEnrollment(); x.ddmEnabled = true;
      x.profiles = [{ payloadIdentifier: "com.example.test.enroll" } as never, { payloadIdentifier: "keep.me" } as never];
      x.keychain = { identityUuid: "K1" };
    });
    n = normalizeOnRestore(s);
    expect(n.repairs).toContain("unenroll-completed");
    expect(s.state).toBe("created");
    expect(s.enrollment).toBeUndefined();
    expect(s.ddmEnabled).toBe(false);
    expect(s.keychain.identityUuid).toBeUndefined();
    expect(s.profiles.map((p) => p.payloadIdentifier)).toEqual(["keep.me"]);
    // killed mid-erase -> wipe completes, hardware identity survives
    s = mk((x) => { x.state = "erasing"; x.enrollment = fakeEnrollment(); x.apps = [{ identifier: "a.b" } as never]; });
    const udid = s.udid, serial = s.os.serialNumber;
    n = normalizeOnRestore(s);
    expect(n.repairs).toContain("erase-completed");
    expect(s.state).toBe("created");
    expect(s.udid).toBe(udid);
    expect(s.os.serialNumber).toBe(serial);
    expect(s.enrollment).toBeUndefined();
    // killed mid-restart -> boot completes into BFU
    s = mk((x) => { x.state = "enrolled"; x.enrollment = fakeEnrollment(); x.power = "restarting"; x.lockState = "unlocked"; });
    n = normalizeOnRestore(s);
    expect(n.repairs).toContain("restart-completed");
    expect(s.power).toBe("on");
    expect(s.lockState).toBe("locked-before-first-unlock");
    expect(s.state).toBe("enrolled"); // enrollment untouched by a reboot
    // healthy snapshot -> no repairs
    s = mk((x) => { x.state = "enrolled"; x.enrollment = fakeEnrollment(); });
    expect(normalizeOnRestore(s).repairs).toEqual([]);
  });
});

describe("enrollment flows (B-ENR-*, B-ST-01)", () => {
  test("Authenticate -> TokenUpdate -> enrolled; token indexed from the enrolling window", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const snap = actor.snapshot();
    expect(snap.state).toBe("enrolled");
    expect(mdm.checkins.map((c) => c.MessageType)).toEqual(["Authenticate", "TokenUpdate"]);
    expect(h.registry.findByToken(snap.enrollment!.tokenHex)?.udid).toBe(snap.udid);
    expect(h.deliveredPushFor).toContain(snap.udid); // pushes held during enrolling get a delivery attempt
    // second fresh enrollment is rejected while enrolled (B-ENR-03)
    await expect(actor.enrollWithProfile(enrollProfile())).rejects.toThrow("Already enrolled");
    expect(actor.snapshot().state).toBe("enrolled");
    h.close();
  });

  test("Topic without the com.apple.mgmt. prefix is rejected before any CheckIn (B-ENR-08)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await expect(actor.enrollWithProfile(enrollProfile({ topic: "com.example.not-mgmt" }))).rejects.toThrow("com.apple.mgmt.");
    expect(actor.snapshot().state).toBe("created");
    expect(mdm.checkins).toEqual([]);
    h.close();
  });

  test("Authenticate failure rolls back to created and de-indexes the token (B-ST-01)", async () => {
    mdm.reset();
    mdm.opts.authenticateStatus = 403;
    const h = harness();
    const actor = h.registry.create();
    await expect(actor.enrollWithProfile(enrollProfile())).rejects.toThrow("Authenticate failed: HTTP 403");
    const snap = actor.snapshot();
    expect(snap.state).toBe("created");
    expect(snap.enrollment).toBeUndefined();
    expect(eventKinds(h, snap.udid)).toContain("enroll.failed");
    expect(mdm.checkins.map((c) => c.MessageType)).toEqual(["Authenticate"]); // no TokenUpdate after failure
    h.close();
  });

  test("enrollment is serialized with actor work (a queued action cannot interleave)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    const enrolling = actor.enrollWithProfile(enrollProfile());
    const locking = actor.run({ kind: "action", action: { type: "lock" } });
    await Promise.all([enrolling, locking]);
    const snap = actor.snapshot();
    expect(snap.state).toBe("enrolled");
    expect(snap.lockState).toBe("locked"); // applied after enrollment completed, not mid-flight
    h.close();
  });
});

describe("unenroll flows (B-ENR-17/18, B-CHK-04)", () => {
  test("unenroll passes through unenrolling, sends CheckOut once, wipes enrollment-side state", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const before = actor.snapshot();
    const tokenHex = before.enrollment!.tokenHex;
    h.repos.push.setPending(tokenHex.toLowerCase(), before.udid, before.enrollment!.pushMagic, before.enrollment!.topic, "id-1");
    let stateAtCheckOut = "";
    mdm.onCheckOut = () => { stateAtCheckOut = h.repos.devices.get(before.udid)!.state; };
    await actor.run({ kind: "action", action: { type: "unenroll" } });
    const after = actor.snapshot();
    expect(stateAtCheckOut).toBe("unenrolling"); // transition persisted before the send (§6.3)
    expect(mdm.checkins.filter((c) => c.MessageType === "CheckOut").length).toBe(1);
    expect(after.state).toBe("created");
    expect(after.enrollment).toBeUndefined();
    expect(after.ddmEnabled).toBe(false);
    expect(after.keychain.identityUuid).toBeUndefined();
    expect(after.profiles.some((p) => p.payloadIdentifier === "com.example.test.enroll")).toBe(false);
    expect(h.registry.findByToken(tokenHex)).toBeUndefined();
    expect(h.repos.push.pendingForUdid(before.udid)).toEqual([]); // held push discarded
    expect(h.cancelled).toContain(`connect-retry:${before.udid}`);
    h.close();
  });

  test("CheckOutWhenRemoved=false unenrolls without any CheckOut", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile({ checkOutWhenRemoved: false }));
    await actor.run({ kind: "action", action: { type: "unenroll" } });
    expect(actor.snapshot().state).toBe("created");
    expect(mdm.checkins.some((c) => c.MessageType === "CheckOut")).toBe(false);
    h.close();
  });

  test("PayloadRemovalDisallowed MDM profile refuses local unenroll (B-ENR-14)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile({ removalDisallowed: true }));
    await expect(actor.run({ kind: "action", action: { type: "unenroll" } })).rejects.toThrow("removal is disallowed");
    expect(actor.snapshot().state).toBe("enrolled");
    expect(mdm.checkins.some((c) => c.MessageType === "CheckOut")).toBe(false);
    h.close();
  });

  test("401 on TokenUpdate forces local unenroll without CheckOut (B-ENR-18)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const tokenHex = actor.snapshot().enrollment!.tokenHex;
    mdm.opts.tokenUpdateStatus = 401;
    await actor.run({ kind: "action", action: { type: "token-update" } });
    const snap = actor.snapshot();
    expect(snap.state).toBe("created");
    expect(snap.enrollment).toBeUndefined();
    expect(h.registry.findByToken(tokenHex)).toBeUndefined();
    expect(mdm.checkins.some((c) => c.MessageType === "CheckOut")).toBe(false);
    expect(eventKinds(h, snap.udid)).toContain("unenroll.forced");
    h.close();
  });

  test("401 on Connect reconciles profile, keychain, token index, and held push (B-ENR-18)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const before = actor.snapshot();
    h.repos.push.setPending(before.enrollment!.tokenHex, before.udid, before.enrollment!.pushMagic, before.enrollment!.topic, "id-3");
    mdm.opts.connectStatus = 401;
    await actor.run({ kind: "wake", topic: before.enrollment!.topic, pushMagic: before.enrollment!.pushMagic, source: "manual" });
    const after = actor.snapshot();
    expect(after.state).toBe("created");
    expect(after.enrollment).toBeUndefined();
    expect(after.profiles.some((p) => p.payloadIdentifier === "com.example.test.enroll")).toBe(false);
    expect(after.keychain.identityUuid).toBeUndefined();
    expect(h.registry.findByToken(before.enrollment!.tokenHex)).toBeUndefined();
    expect(h.repos.push.pendingForUdid(before.udid)).toEqual([]);
    expect(eventKinds(h, before.udid)).toContain("lifecycle.enrollment-lost-during-connect");
    h.close();
  });

  test("transient TokenUpdate failure schedules a bounded-backoff retry (B-ERR-06)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    mdm.opts.tokenUpdateStatus = 500;
    await actor.run({ kind: "action", action: { type: "token-update" } });
    expect(actor.snapshot().state).toBe("enrolled"); // still managed, just retrying
    expect(h.scheduled.map((t) => t.timerId)).toContain(`token-update-retry:${actor.udid}`);
    mdm.opts.tokenUpdateStatus = 200;
    await actor.run({ kind: "timer", timerId: `token-update-retry:${actor.udid}` });
    expect(mdm.checkins.filter((c) => c.MessageType === "TokenUpdate").length).toBe(3); // enroll + 500 + retry
    h.close();
  });
});

describe("wake handling + power/sleep transitions (B-ST-02/04/07, B-CON-07)", () => {
  test("wake is ignored unless enrolled, powered on, topic and PushMagic all match", async () => {
    mdm.reset();
    const h = harness();
    // directly-constructed actor still mid-enrollment (B-ST-02)
    const snap = createSnapshot();
    snap.state = "enrolling";
    snap.enrollment = fakeEnrollment();
    const actor = new DeviceActor(snap, h.deps);
    await actor.run({ kind: "wake", topic: snap.enrollment.topic, pushMagic: "MAGIC-1", source: "apns" });
    expect(mdm.connects).toEqual([]);
    expect(eventKinds(h, snap.udid)).toContain("wake.ignored-state");
    snap.state = "enrolled";
    await actor.run({ kind: "wake", topic: "com.apple.mgmt.External.foreign", pushMagic: "MAGIC-1", source: "apns" });
    expect(eventKinds(h, snap.udid)).toContain("wake.ignored-topic-mismatch");
    await actor.run({ kind: "wake", topic: snap.enrollment.topic, pushMagic: "WRONG", source: "apns" });
    expect(eventKinds(h, snap.udid)).toContain("wake.ignored-pushmagic-mismatch");
    expect(mdm.connects).toEqual([]);
    await actor.run({ kind: "wake", topic: snap.enrollment.topic, pushMagic: "MAGIC-1", source: "apns" });
    expect(mdm.connects.length).toBe(1); // daemon woke and Connected
    expect(mdm.connects[0].Status).toBe("Idle");
    h.close();
  });

  test("identical wakes queued back-to-back coalesce; a different-magic wake is never merged away", async () => {
    mdm.reset();
    mdm.opts.connectDelayMs = 120;
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const enr = actor.snapshot().enrollment!;
    actor.enqueue({ kind: "wake", topic: enr.topic, pushMagic: enr.pushMagic, source: "apns" });
    actor.enqueue({ kind: "wake", topic: enr.topic, pushMagic: enr.pushMagic, source: "apns" });
    actor.enqueue({ kind: "wake", topic: enr.topic, pushMagic: enr.pushMagic, source: "apns" });
    await waitFor(() => mdm.connects.length >= 1);
    await sleep(300);
    expect(mdm.connects.length).toBe(1);
    expect(eventKinds(h, actor.udid).filter((k) => k === "wake.coalesced").length).toBe(2);
    // stale wake queued first must not swallow the real one behind it
    actor.enqueue({ kind: "wake", topic: enr.topic, pushMagic: "STALE", source: "apns" });
    actor.enqueue({ kind: "wake", topic: enr.topic, pushMagic: enr.pushMagic, source: "apns" });
    await waitFor(() => mdm.connects.length >= 2);
    h.close();
  });

  test("powered-off device ignores user/daemon actions; restart comes back BFU and boots", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    await actor.run({ kind: "action", action: { type: "power", power: "off" } });
    await actor.run({ kind: "action", action: { type: "lock" } });
    await actor.run({ kind: "action", action: { type: "set-os-version", osVersion: "99.0" } });
    await actor.run({ kind: "action", action: { type: "wake" } });
    let snap = actor.snapshot();
    expect(snap.lockState).toBe("unlocked"); // untouched while off
    expect(snap.os.osVersion).not.toBe("99.0");
    expect(mdm.connects).toEqual([]);
    expect(eventKinds(h, snap.udid).filter((k) => k === "action.ignored-power-off").length).toBe(3);

    await actor.run({ kind: "action", action: { type: "restart-sim" } });
    snap = actor.snapshot();
    expect(snap.power).toBe("on");
    expect(snap.lockState).toBe("locked-before-first-unlock");
    expect(h.deliveredPushFor).toContain(snap.udid); // boot takes held pushes
    // locking a BFU device keeps BFU; unlocking BFU self-polls (B-CON-07)
    await actor.run({ kind: "action", action: { type: "lock" } });
    expect(actor.snapshot().lockState).toBe("locked-before-first-unlock");
    await actor.run({ kind: "action", action: { type: "unlock" } });
    expect(actor.snapshot().lockState).toBe("unlocked");
    expect(mdm.connects.length).toBe(1);
    h.close();
  });

  test("power-on when already on is not a reboot (lock state preserved)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    await actor.run({ kind: "action", action: { type: "power", power: "on" } });
    expect(actor.snapshot().lockState).toBe("unlocked");
    h.close();
  });
});

describe("restore (interrupt/resume, B-ST-08)", () => {
  test("mid-enrollment crash is rolled back on restore and its held push is discarded", async () => {
    mdm.reset();
    const h = harness();
    const snap = createSnapshot();
    snap.state = "enrolling";
    snap.enrollment = fakeEnrollment();
    h.repos.devices.save(snap);
    h.repos.push.setPending(snap.enrollment.tokenHex, snap.udid, "MAGIC-1", snap.enrollment.topic, "id-9");
    const h2 = harness(h); // "new process" over the same DB
    h2.registry.restoreAll();
    await sleep(200);
    const restored = h2.registry.get(snap.udid)!.snapshot();
    expect(restored.state).toBe("created");
    expect(restored.enrollment).toBeUndefined();
    expect(h2.registry.findByToken(snap.enrollment.tokenHex)).toBeUndefined();
    expect(h.repos.push.pendingForUdid(snap.udid)).toEqual([]);
    const ev = h.repos.events.list(snap.udid).find((e) => e.kind === "restore.normalized");
    expect((ev?.detail as { repairs: string[] }).repairs).toContain("enroll-rolled-back");
    expect(mdm.connects).toEqual([]);
    h.close();
  });

  test("a persisted pendingResult is re-sent first thing after restore (B-CON-05)", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const snap = h.repos.devices.get(actor.udid)!;
    snap.pendingResult = { Status: "Acknowledged", CommandUUID: "CMD-RETAINED-1", UDID: actor.udid };
    h.repos.devices.save(snap);
    const h2 = harness(h);
    h2.registry.restoreAll();
    await waitFor(() => mdm.connects.length >= 1);
    expect(mdm.connects[0].CommandUUID).toBe("CMD-RETAINED-1");
    expect(mdm.connects[0].Status).toBe("Acknowledged");
    expect(h2.registry.get(actor.udid)!.snapshot().pendingResult).toBeUndefined(); // cleared on 2xx
    h.close();
  });

  test("restore while powered off neither connects nor loses the retained result", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    await actor.run({ kind: "action", action: { type: "power", power: "off" } });
    const snap = h.repos.devices.get(actor.udid)!;
    snap.pendingResult = { Status: "Acknowledged", CommandUUID: "CMD-HELD-OFF", UDID: actor.udid };
    h.repos.devices.save(snap);
    const h2 = harness(h);
    h2.registry.restoreAll();
    await sleep(250);
    expect(mdm.connects).toEqual([]);
    const actor2 = h2.registry.get(actor.udid)!;
    expect(actor2.snapshot().pendingResult).toBeDefined();
    await actor2.run({ kind: "action", action: { type: "power", power: "on" } });
    await waitFor(() => mdm.connects.length >= 1);
    expect(mdm.connects[0].CommandUUID).toBe("CMD-HELD-OFF"); // boot sequence re-sends it
    h.close();
  });

  test("registry.delete removes token index, held push, and timers", async () => {
    mdm.reset();
    const h = harness();
    const actor = h.registry.create();
    await actor.enrollWithProfile(enrollProfile());
    const snap = actor.snapshot();
    h.repos.push.setPending(snap.enrollment!.tokenHex, snap.udid, snap.enrollment!.pushMagic, snap.enrollment!.topic, "id-2");
    h.repos.timers.save(`connect-retry:${snap.udid}`, snap.udid, Date.now() + 1000);
    expect(h.registry.delete(snap.udid)).toBe(true);
    expect(h.registry.findByToken(snap.enrollment!.tokenHex)).toBeUndefined();
    expect(h.repos.push.pendingForUdid(snap.udid)).toEqual([]);
    expect(h.cancelled).toContain(`connect-retry:${snap.udid}`);
    expect(h.repos.devices.get(snap.udid)).toBeUndefined();
    h.close();
  });
});



