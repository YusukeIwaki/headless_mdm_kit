// Unit tests for the pseudo-APNs + wake->Connect path (ARCH §7, BEHAVIOR §8).
// Run: bun test src/push
import { afterAll, describe, expect, test } from "bun:test";
import { loadConfig } from "../config.ts";
import { Semaphore, StreamBus } from "../core/index.ts";
import { DeviceRegistry, type DeviceActor, type DeviceDeps } from "../device/index.ts";
import { makeRepos, Persistence, type Repos } from "../persistence/index.ts";
import { buildPlist, parsePlist } from "../plist/index.ts";
import { InProcessWakeBus, PollingWakeSource, PseudoApns } from "./index.ts";

// --- fake MDM server (CheckIn/Connect over real HTTP) -----------------------
interface FakeMdm {
  base: string;
  checkins: Array<Record<string, unknown>>;
  connects: Array<Record<string, unknown>>;
  opts: { authenticateStatus: number; tokenUpdateStatus: number; connectStatus: number };
  reset(): void;
}
function startFakeMdm(): FakeMdm {
  const fake: FakeMdm = {
    base: "", checkins: [], connects: [],
    opts: { authenticateStatus: 200, tokenUpdateStatus: 200, connectStatus: 200 },
    reset() { fake.checkins = []; fake.connects = []; fake.opts = { authenticateStatus: 200, tokenUpdateStatus: 200, connectStatus: 200 }; },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const msg = parsePlist(new Uint8Array(await req.arrayBuffer())) as Record<string, unknown>;
      if (url.pathname === "/checkin") {
        fake.checkins.push(msg);
        const status = msg.MessageType === "Authenticate" ? fake.opts.authenticateStatus
          : msg.MessageType === "TokenUpdate" ? fake.opts.tokenUpdateStatus : 200;
        return new Response("", { status });
      }
      if (url.pathname === "/connect") { fake.connects.push(msg); return new Response("", { status: fake.opts.connectStatus }); }
      return new Response("not found", { status: 404 });
    },
  });
  fake.base = `http://127.0.0.1:${server.port}`;
  afterAll(() => server.stop(true));
  return fake;
}
const mdm = startFakeMdm();

function enrollProfile(opts: { topic?: string; checkOutWhenRemoved?: boolean } = {}): Uint8Array {
  const identityUuid = crypto.randomUUID().toUpperCase();
  return buildPlist({
    PayloadType: "Configuration", PayloadVersion: 1,
    PayloadIdentifier: "com.example.test.enroll", PayloadUUID: crypto.randomUUID().toUpperCase(),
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

// --- device stack (registry + pseudo-APNs over the given repos) -------------
interface Stack { registry: DeviceRegistry; apns: PseudoApns }
function buildStack(repos: Repos): Stack {
  let registry: DeviceRegistry;
  let apns: PseudoApns;
  const deps: DeviceDeps = {
    repos, semaphore: new Semaphore(8), stream: new StreamBus(), config: loadConfig({}),
    scheduleTimer: () => {}, cancelTimer: () => {},
    onEnrollmentChanged: (snap) => registry.indexEnrollment(snap),
    deliverPendingPush: (udid) => { apns.deliverPending(udid); },
  };
  registry = new DeviceRegistry(deps);
  apns = new PseudoApns(repos, registry, new InProcessWakeBus(registry));
  return { registry, apns };
}
function freshStack(): { stack: Stack; repos: Repos; close(): void } {
  const persistence = new Persistence(":memory:");
  const repos = makeRepos(persistence);
  return { stack: buildStack(repos), repos, close: () => persistence.close() };
}
async function enrolledDevice(stack: Stack, profileOpts = {}): Promise<{ actor: DeviceActor; udid: string; tokenHex: string; pushMagic: string; topic: string }> {
  const actor = stack.registry.create();
  await actor.enrollWithProfile(enrollProfile(profileOpts));
  const snap = actor.snapshot();
  expect(snap.state).toBe("enrolled");
  return { actor, udid: snap.udid, tokenHex: snap.enrollment!.tokenHex, pushMagic: snap.enrollment!.pushMagic, topic: snap.enrollment!.topic };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timeout"); await sleep(10); }
}
const logResults = (repos: Repos, udid: string): string[] =>
  repos.push.listLog(udid, 100).map((r) => String(r.result));

describe("send + wake -> Connect", () => {
  test("valid push wakes exactly the target device, which Connects with Idle (B-PSH-01/03, B-CON-01)", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    const receipt = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
    expect(receipt.ok).toBe(true);
    expect(receipt.status).toBe(200);
    expect(receipt.apnsId).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
    await waitFor(() => mdm.connects.length >= 1);
    expect(mdm.connects[0].Status).toBe("Idle");
    expect(mdm.connects[0].UDID).toBe(d.udid);
    expect(logResults(repos, d.udid)).toContain("accepted");
    expect(logResults(repos, d.udid)).toContain("delivered");
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    close();
  });

  test("wrong PushMagic is accepted by APNs but silently dropped by the device (B-PSH-03)", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    const receipt = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: "STALE-MAGIC" });
    expect(receipt.ok).toBe(true); // real APNs cannot know the magic is stale
    await sleep(250);
    expect(mdm.connects.length).toBe(0);
    const kinds = repos.events.list(d.udid).map((e) => e.kind);
    expect(kinds).toContain("wake.ignored-pushmagic-mismatch");
    close();
  });

  test("polling fallback wakes reachable devices through the same path (ARCH §7.3)", async () => {
    mdm.reset();
    const { stack, close } = freshStack();
    const d = await enrolledDevice(stack);
    const poll = new PollingWakeSource(stack.registry, new InProcessWakeBus(stack.registry), 1000);
    expect(poll.pollOnce()).toBe(1);
    await waitFor(() => mdm.connects.length >= 1);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    expect(poll.pollOnce()).toBe(0);
    close();
  });
});

describe("send validation (APNs error table, U-06)", () => {
  test("token and header errors map to APNs reasons", async () => {
    mdm.reset();
    const { stack, close } = freshStack();
    const d = await enrolledDevice(stack);
    const send = (token: string, headers: object, payload: { mdm?: unknown }) =>
      stack.apns.send(token, headers as never, payload);
    const h = { topic: d.topic, pushType: "mdm" };
    expect(await send("", h, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "MissingDeviceToken" });
    expect(await send("zzzzzzzz", h, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadDeviceToken" });
    expect(await send("abc", h, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadDeviceToken" }); // odd-length hex
    expect(await send("00".repeat(32), h, { mdm: d.pushMagic })).toMatchObject({ status: 410, reason: "Unregistered" });
    expect(await send(d.tokenHex, { ...h, apnsId: "not-a-uuid" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadMessageId" });
    expect(await send(d.tokenHex, { ...h, expiration: "-1" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadExpirationDate" });
    expect(await send(d.tokenHex, { ...h, priority: "7" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadPriority" });
    expect(await send(d.tokenHex, { topic: d.topic, pushType: "alert" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "InvalidPushType" });
    expect(await send(d.tokenHex, { topic: "com.example.app", pushType: "mdm" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "BadTopic" });
    expect(await send(d.tokenHex, { topic: "com.apple.mgmt.External.other", pushType: "mdm" }, { mdm: d.pushMagic })).toMatchObject({ status: 400, reason: "DeviceTokenNotForTopic" });
    expect(await send(d.tokenHex, h, {})).toMatchObject({ status: 400, reason: "PayloadEmpty" });
    expect(await send(d.tokenHex, h, { mdm: 42 })).toMatchObject({ status: 400, reason: "PayloadEmpty" });
    expect(await send(d.tokenHex, h, { mdm: d.pushMagic, aps: { alert: "hi" } } as never)).toMatchObject({ status: 400, reason: "BadPayload" });
    // missing topic is lenient (single-topic provider assumption), wrong topic is not
    expect((await send(d.tokenHex, { pushType: "mdm" }, { mdm: d.pushMagic })).ok).toBe(true);
    await waitFor(() => mdm.connects.length >= 1);
    close();
  });
});

describe("HTTP ingress POST /3/device/<token>", () => {
  test("APNs-shaped statuses, apns-id echo, 410 timestamp, size and collapse-id limits", async () => {
    mdm.reset();
    const { stack, close } = freshStack();
    const d = await enrolledDevice(stack);
    const call = (path: string, init: RequestInit) => stack.apns.handleHttp(new Request(`http://sim${path}`, init));
    const myId = "123e4567-e89b-42d3-a456-4266554400a0";
    const ok = await call(`/3/device/${d.tokenHex}`, {
      method: "POST",
      headers: { "apns-topic": d.topic, "apns-push-type": "mdm", "apns-id": myId },
      body: JSON.stringify({ mdm: d.pushMagic }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("apns-id")).toBe(myId);
    expect(await ok.text()).toBe("");
    await waitFor(() => mdm.connects.length >= 1);

    const get = await call(`/3/device/${d.tokenHex}`, { method: "GET" });
    expect(get.status).toBe(405);
    expect(await get.json()).toEqual({ reason: "MethodNotAllowed" });

    const nonHex = await call(`/3/device/not-a-token!`, { method: "POST", body: "{}" });
    expect(nonHex.status).toBe(400);
    expect(await nonHex.json()).toEqual({ reason: "BadDeviceToken" });

    const badPath = await call(`/3/device/${d.tokenHex}/extra`, { method: "POST", body: "{}" });
    expect(badPath.status).toBe(404);
    expect(await badPath.json()).toEqual({ reason: "BadPath" });

    const gone = await call(`/3/device/${"00".repeat(32)}`, { method: "POST", headers: { "apns-topic": d.topic }, body: JSON.stringify({ mdm: "x" }) });
    expect(gone.status).toBe(410);
    const goneBody = (await gone.json()) as { reason: string; timestamp: number };
    expect(goneBody.reason).toBe("Unregistered");
    expect(typeof goneBody.timestamp).toBe("number");

    const tooLarge = await call(`/3/device/${d.tokenHex}`, {
      method: "POST", headers: { "apns-topic": d.topic },
      body: JSON.stringify({ mdm: d.pushMagic, pad: "x".repeat(5000) }),
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ reason: "PayloadTooLarge" });

    const badCollapse = await call(`/3/device/${d.tokenHex}`, {
      method: "POST", headers: { "apns-topic": d.topic, "apns-collapse-id": "c".repeat(65) },
      body: JSON.stringify({ mdm: d.pushMagic }),
    });
    expect(badCollapse.status).toBe(400);
    expect(await badCollapse.json()).toEqual({ reason: "BadCollapseId" });
    close();
  });
});

describe("storage: coalescing, expiration, priority (B-PSH-02, B-ST-07)", () => {
  test("pushes while powered off coalesce to one and deliver once on power-on", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    for (let i = 0; i < 3; i++) {
      const r = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
      expect(r.ok).toBe(true);
    }
    expect(repos.push.pendingForUdid(d.udid).length).toBe(1);
    expect(logResults(repos, d.udid)).toContain("held-power-off");
    await sleep(150);
    expect(mdm.connects.length).toBe(0);
    await d.actor.run({ kind: "action", action: { type: "power", power: "on" } });
    await waitFor(() => mdm.connects.length >= 1);
    await sleep(200);
    expect(mdm.connects.length).toBe(1); // exactly one Connect for three pushes
    expect(d.actor.snapshot().lockState).toBe("locked-before-first-unlock"); // cold boot = BFU
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    close();
  });

  test("apns-expiration=0 is never stored; past expiration is discarded on arrival", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    const r0 = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm", expiration: "0" }, { mdm: d.pushMagic });
    expect(r0.ok).toBe(true);
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    expect(logResults(repos, d.udid)).toContain("dropped-expiration-0");
    await d.actor.run({ kind: "action", action: { type: "power", power: "on" } });
    await sleep(200);
    expect(mdm.connects.length).toBe(0);
    const past = String(Math.floor(Date.now() / 1000) - 60);
    const r1 = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm", expiration: past }, { mdm: d.pushMagic });
    expect(r1.ok).toBe(true);
    expect(logResults(repos, d.udid)).toContain("expired-on-arrival");
    await sleep(150);
    expect(mdm.connects.length).toBe(0);
    // expiration=0 while reachable delivers immediately without storing
    const r2 = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm", expiration: "0" }, { mdm: d.pushMagic });
    expect(r2.ok).toBe(true);
    await waitFor(() => mdm.connects.length >= 1);
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    close();
  });

  test("a stored push that expires while held is dropped at power-on", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    const exp = String(Math.floor(Date.now() / 1000) + 1);
    await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm", expiration: exp }, { mdm: d.pushMagic });
    expect(repos.push.pendingForUdid(d.udid).length).toBe(1);
    await sleep(1300);
    await d.actor.run({ kind: "action", action: { type: "power", power: "on" } });
    await sleep(250);
    expect(mdm.connects.length).toBe(0);
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    expect(logResults(repos, d.udid)).toContain("expired");
    close();
  }, 10000);

  test("priority 1 does not awaken the device; next unlock releases it", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "lock" } });
    const r = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm", priority: "1" }, { mdm: d.pushMagic });
    expect(r.ok).toBe(true);
    await sleep(200);
    expect(mdm.connects.length).toBe(0);
    expect(repos.push.pendingForUdid(d.udid).length).toBe(1);
    expect(logResults(repos, d.udid)).toContain("held-priority-1");
    await d.actor.run({ kind: "action", action: { type: "unlock" } });
    await waitFor(() => mdm.connects.length >= 1);
    close();
  });
});

describe("interrupt/resume + unenroll (B-ST-08, B-ENR-17)", () => {
  test("a held push survives a process restart and delivers after power-on", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
    expect(repos.push.pendingForUdid(d.udid).length).toBe(1);

    // Simulate process restart: fresh registry/APNs over the same DB.
    const stack2 = buildStack(repos);
    stack2.registry.restoreAll();
    await sleep(250);
    expect(mdm.connects.length).toBe(0); // still powered off after restore: held, not lost
    expect(repos.push.pendingForUdid(d.udid).length).toBe(1);

    const actor2 = stack2.registry.get(d.udid)!;
    await actor2.run({ kind: "action", action: { type: "power", power: "on" } });
    await waitFor(() => mdm.connects.length >= 1);
    expect(mdm.connects[0].UDID).toBe(d.udid);
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    close();
  });

  test("after unenroll the token is Unregistered and held pushes are discarded", async () => {
    mdm.reset();
    const { stack, repos, close } = freshStack();
    const d = await enrolledDevice(stack);
    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
    await d.actor.run({ kind: "action", action: { type: "power", power: "on" } });
    await waitFor(() => mdm.connects.length >= 1);
    await d.actor.run({ kind: "action", action: { type: "unenroll" } });
    expect(d.actor.snapshot().state).toBe("created");
    expect(mdm.checkins.some((c) => c.MessageType === "CheckOut")).toBe(true);
    const r = await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
    expect(r).toMatchObject({ status: 410, reason: "Unregistered" });
    expect(stack.registry.findByToken(d.tokenHex)).toBeUndefined();
    expect(repos.push.pendingForUdid(d.udid)).toEqual([]);
    close();
  });
});

describe("simulator-only endpoints /__sim/*", () => {
  test("manual wake honors power state and PushMagic; pending/log are readable (B-PSH-04/05)", async () => {
    mdm.reset();
    const { stack, close } = freshStack();
    const d = await enrolledDevice(stack);
    const sim = (path: string, init?: RequestInit) => stack.apns.handleSim(new Request(`http://sim${path}`, init));
    const wake = async (body: unknown) => ((await (await sim("/__sim/wake", { method: "POST", body: JSON.stringify(body) })).json()) as { results: Array<{ udid: string; ok: boolean; queued?: boolean; error?: string }> }).results;

    expect(await wake({ udids: [d.udid] })).toEqual([{ udid: d.udid, ok: true, queued: true }]);
    await waitFor(() => mdm.connects.length >= 1);

    expect((await wake({ udids: [d.udid], pushMagic: "WRONG" }))[0].ok).toBe(true); // queued, actor drops it
    await sleep(200);
    expect(mdm.connects.length).toBe(1);

    await d.actor.run({ kind: "action", action: { type: "power", power: "off" } });
    expect(await wake({ udids: [d.udid] })).toEqual([{ udid: d.udid, ok: false, error: "held-power-off" }]);

    await stack.apns.send(d.tokenHex, { topic: d.topic, pushType: "mdm" }, { mdm: d.pushMagic });
    const pending = (await (await sim(`/__sim/push-pending?udid=${d.udid}`)).json()) as { pending: unknown[] };
    expect(pending.pending.length).toBe(1);
    const noUdid = await sim("/__sim/push-pending");
    expect(noUdid.status).toBe(400);
    const log = (await (await sim(`/__sim/push-log?udid=${d.udid}`)).json()) as { log: Array<{ result: string }> };
    expect(log.log.map((r) => r.result)).toContain("held-power-off");
    close();
  });
});



