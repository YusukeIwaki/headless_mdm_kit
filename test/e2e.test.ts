// End-to-end vertical slice: create -> enroll (stub MDM) -> pseudo-APNs wake ->
// Connect (DeviceInformation) -> DDM sync -> restart/restore. Run: bun test
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { buildBinaryPlist, buildPlist, parsePlist } from "../src/plist/index.ts";

const dir = mkdtempSync(join(tmpdir(), "mdm-sim-"));
const dbPath = join(dir, "sim.db");
let app: App;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r, s) => app.fetch(r, s), websocket: { open() {}, message() {}, close() {} } });
const port = server.port ?? 0;
const base = `http://127.0.0.1:${port}`;
app = createApp({ ...loadConfig({}), host: "127.0.0.1", port, publicUrl: base, dbPath, blobDir: join(dir, "blobs") });

afterAll(() => { server.stop(true); app.stop(); rmSync(dir, { recursive: true, force: true }); });

async function j(path: string, opts?: RequestInit): Promise<{ status: number; body: never }> {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as never };
}
const post = (path: string, body: unknown) => j(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("plist codec round-trips XML and binary", () => {
  const v = { Name: "x", Data: Buffer.from("hello"), Count: 3, When: new Date("2026-01-01T00:00:00Z") };
  const xmlBack = parsePlist(buildPlist(v)) as typeof v;
  expect(xmlBack.Name).toBe("x");
  expect(Buffer.from(xmlBack.Data as Uint8Array).toString()).toBe("hello");
  const binBack = parsePlist(buildBinaryPlist(v)) as typeof v;
  expect(binBack.Count).toBe(3);
});

test("vertical slice: create/enroll/connect/DDM/push/restore", async () => {
  const created = await post("/api/devices", { count: 2, template: { supervised: true } });
  expect(created.status).toBe(201);
  const udid = (created.body as { devices: Array<{ udid: string }> }).devices[0].udid;
  expect(udid).toMatch(/^[0-9A-F-]{36}$/);

  const enroll = await post(`/api/devices/${udid}/enroll`, { stub: true });
  expect(enroll.status).toBe(200);
  expect((enroll.body as { device: { state: string } }).device.state).toBe("enrolled");

  // Queue DeviceInformation -> stub pushes via pseudo-APNs -> device Connects.
  const q = await post("/stub-mdm/api/commands", { udids: [udid], command: { requestType: "DeviceInformation", Queries: ["UDID", "SerialNumber", "OSVersion", "BogusQuery"] } });
  expect(((q.body as { results: Array<{ push: string }> }).results[0]).push).toBe("sent");
  await sleep(600);
  const cmds = await j(`/stub-mdm/api/commands?udid=${udid}`);
  const done = (cmds.body as { commands: Array<{ status: string; result: { QueryResponses?: Record<string, unknown> } }> }).commands.find((c) => c.status === "acknowledged");
  expect(done).toBeDefined();
  expect(done!.result.QueryResponses?.UDID).toBe(udid);
  expect(done!.result.QueryResponses?.BogusQuery).toBeUndefined();

  // External-style APNs HTTP ingress: bad token, then real token with wrong magic (ignored silently).
  const bad = await fetch(`${base}/3/device/deadbeefdeadbeef`, { method: "POST", headers: { "apns-push-type": "mdm", "apns-topic": "com.apple.mgmt.External.simulator" }, body: JSON.stringify({ mdm: "whatever" }) });
  expect(bad.status).toBe(410);

  // DDM sync via DeclarativeManagement command.
  await post("/stub-mdm/api/commands", { udids: [udid], command: { requestType: "DeclarativeManagement", Data: "__TOKENS__" } });
  await sleep(800);
  const detail = await j(`/api/devices/${udid}`);
  const dev = (detail.body as { device: { ddmEnabled: boolean; ddm: { declarations: Record<string, unknown> }; apps: Array<{ identifier: string }> } }).device;
  expect(dev.ddmEnabled).toBe(true);
  expect(Object.keys(dev.ddm.declarations).length).toBe(5);
  expect(dev.apps.some((a) => a.identifier === "com.example.demoapp")).toBe(true);
  const ddmStatus = await j(`/stub-mdm/api/status?udid=${udid}`);
  expect((ddmStatus.body as { status: { StatusItems: Record<string, unknown> } }).status.StatusItems).toBeDefined();

  // Restart on the same DB: devices restore from persistence.
  app.stop();
  app = createApp({ ...loadConfig({}), host: "127.0.0.1", port, publicUrl: base, dbPath, blobDir: join(dir, "blobs") });
  await sleep(200);
  const list = await j("/api/devices");
  const restored = (list.body as { devices: Array<{ udid: string; state: string; ddmEnabled: boolean }> }).devices;
  expect(restored.length).toBe(2);
  expect(restored.find((d) => d.udid === udid)?.state).toBe("enrolled");
  expect(restored.find((d) => d.udid === udid)?.ddmEnabled).toBe(true);
}, 30000);
