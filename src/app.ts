// Composition root helpers (ARCH §1, §12): one Bun.serve listener, path-multiplexed.
import { join } from "node:path";
import type { Config } from "./config.ts";
import { controlApiHandler } from "./console/index.ts";
import { Scheduler, Semaphore, StreamBus } from "./core/index.ts";
import { DeviceRegistry, type DeviceDeps } from "./device/index.ts";
import { BlobStore, makeRepos, Persistence, type Repos } from "./persistence/index.ts";
import { InProcessWakeBus, PseudoApns } from "./push/index.ts";
import { StubMdm } from "./stubmdm/index.ts";

export interface App {
  config: Config;
  persistence: Persistence;
  repos: Repos;
  registry: DeviceRegistry;
  apns: PseudoApns;
  stub?: StubMdm;
  stream: StreamBus;
  fetch(req: Request, server: { upgrade(req: Request): boolean }): Promise<Response> | Response;
  websocket: {
    open(ws: { subscribe(t: string): void }): void;
    message(): void;
    close(): void;
  };
  stop(): void;
}

const WEB_DIR = join(import.meta.dir, "web");

export function createApp(config: Config): App {
  const persistence = new Persistence(config.dbPath);
  const repos = makeRepos(persistence);
  const blobs = new BlobStore(config.blobDir);
  void blobs; // reserved: profile/wallpaper blob-ification (ARCH §6.2)
  const stream = new StreamBus();
  const scheduler = new Scheduler();

  let registry: DeviceRegistry;
  let apns: PseudoApns;
  const deps: DeviceDeps = {
    repos,
    semaphore: new Semaphore(config.maxConcurrentOutbound),
    stream,
    config,
    scheduleTimer: (udid, timerId, fireAt) => {
      repos.timers.save(timerId, udid, fireAt);
      scheduler.schedule(timerId, udid, fireAt, (id, u) => {
        repos.timers.delete(id);
        registry.get(u)?.enqueue({ kind: "timer", timerId: id });
      });
    },
    cancelTimer: (timerId) => { repos.timers.delete(timerId); scheduler.cancel(timerId); },
    onEnrollmentChanged: (snap) => registry.indexEnrollment(snap),
    deliverPendingPush: (udid) => apns.deliverPending(udid),
  };
  registry = new DeviceRegistry(deps);
  const bus = new InProcessWakeBus(registry);
  apns = new PseudoApns(repos, registry, bus);
  const stub = config.stubMdmEnabled ? new StubMdm(persistence, repos, apns) : undefined;

  // Restore devices + persisted timers (interrupt/resume).
  registry.restoreAll();
  for (const t of repos.timers.all()) deps.scheduleTimer(t.udid, t.id, t.fireAt);

  const wsSubscribers = new Set<{ send(s: string): void }>();
  stream.subscribe((msg) => {
    const text = JSON.stringify(msg);
    for (const ws of wsSubscribers) { try { ws.send(text); } catch { wsSubscribers.delete(ws); } }
  });

  async function fetchHandler(req: Request, server: { upgrade(req: Request): boolean }): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api/stream") {
      return server.upgrade(req) ? (undefined as unknown as Response) : new Response("upgrade failed", { status: 400 });
    }
    if (path.startsWith("/3/device/")) return apns.handleHttp(req);
    if (path.startsWith("/__sim/")) return apns.handleSim(req);
    if (path.startsWith("/stub-mdm/")) {
      if (!stub) return new Response("stub MDM disabled", { status: 404 });
      return stub.handle(req);
    }
    if (path.startsWith("/api/")) return controlApiHandler(req, { registry, repos, stub, config });
    if (path === "/healthz") return Response.json({ ok: true, devices: registry.all().length, journalMode: persistence.journalMode });
    // static web console
    const rel = path === "/" ? "index.html" : path.startsWith("/assets/") ? path.slice("/assets/".length) : null;
    if (rel && !rel.includes("..")) {
      const file = Bun.file(join(WEB_DIR, rel));
      if (await file.exists()) return new Response(file);
    }
    return new Response("not found", { status: 404 });
  }

  return {
    config, persistence, repos, registry, apns, stub, stream,
    fetch: fetchHandler,
    websocket: {
      open(ws) { wsSubscribers.add(ws as unknown as { send(s: string): void }); },
      message() {},
      close() {},
    },
    stop() { scheduler.stop(); persistence.close(); },
  };
}
