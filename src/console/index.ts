// Control API (ARCH §10.2). Localhost-only, no auth in the skeleton (U-11).
import type { Config } from "../config.ts";
import type { ConsoleAction } from "../contracts/actor.ts";
import type { DeviceRegistry } from "../device/index.ts";
import type { Repos } from "../persistence/index.ts";
import type { StubMdm } from "../stubmdm/index.ts";
import { projectScreen } from "./screen.ts";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });

export interface ConsoleDeps { registry: DeviceRegistry; repos: Repos; stub?: StubMdm; config: Config }

function deviceSummary(deps: ConsoleDeps, udid: string) {
  const actor = deps.registry.get(udid)!;
  const s = actor.snapshot();
  return {
    udid: s.udid,
    state: s.state,
    deviceName: s.os.deviceName,
    productName: s.os.productName,
    osVersion: s.os.osVersion,
    serialNumber: s.os.serialNumber,
    supervised: s.supervised,
    lockState: s.lockState,
    power: s.power,
    ddmEnabled: s.ddmEnabled,
    enrolled: Boolean(s.enrollment),
    serverUrl: s.enrollment?.serverUrl,
    passcodePresent: s.passcodePresent,
    screen: projectScreen(s),
    updatedAt: s.updatedAt,
  };
}

export async function controlApiHandler(req: Request, deps: ConsoleDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  try {
    if (path === "/api/devices" && req.method === "GET") {
      return json({ devices: deps.registry.all().map((a) => deviceSummary(deps, a.udid)) });
    }
    if (path === "/api/devices" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { count?: number; template?: Record<string, unknown> };
      const count = Math.min(Math.max(body.count ?? 1, 1), 500);
      const created = [];
      for (let i = 0; i < count; i++) created.push(deviceSummary(deps, deps.registry.create(body.template ?? {}).udid));
      return json({ devices: created }, 201);
    }
    if (path === "/api/devices/delete" && req.method === "POST") {
      const body = (await req.json()) as { udids: string[] };
      return json({ results: (body.udids ?? []).map((udid) => ({ udid, ok: deps.registry.delete(udid) })) });
    }
    if (path === "/api/actions" && req.method === "POST") {
      const body = (await req.json()) as { udids: string[] | "all"; action: ConsoleAction };
      const targets = body.udids === "all" ? deps.registry.all().map((a) => a.udid) : (body.udids ?? []);
      const results: Array<{ udid: string; ok: boolean; error?: string }> = [];
      for (const udid of targets) {
        const actor = deps.registry.get(udid);
        if (!actor) { results.push({ udid, ok: false, error: "not found" }); continue; }
        try { await actor.run({ kind: "action", action: body.action }); results.push({ udid, ok: true }); }
        catch (e) { results.push({ udid, ok: false, error: String(e) }); }
      }
      return json({ results });
    }
    const m = /^\/api\/devices\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      const udid = decodeURIComponent(m[1]);
      const sub = m[2] ?? "";
      const actor = deps.registry.get(udid);
      if (!actor) return json({ error: "device not found" }, 404);
      const s = actor.snapshot();
      if (sub === "" && req.method === "GET") {
        const { keychain: _k, ...pub } = s; // never expose private keys over the API
        return json({ device: { ...pub, keychain: { identityUuid: s.keychain.identityUuid }, screen: projectScreen(s) } });
      }
      if (sub === "" && req.method === "DELETE") return json({ ok: deps.registry.delete(udid) });
      if (sub === "/profiles" && req.method === "GET") {
        return json({
          profiles: s.profiles.map(({ rawB64: _r, ...p }) => p),
          declarations: Object.values(s.ddm.declarations),
          effective: s.ddm.effective,
        });
      }
      if (sub === "/events" && req.method === "GET") {
        return json({ events: deps.repos.events.list(udid, Number(url.searchParams.get("limit") ?? 100)) });
      }
      if (sub === "/enroll" && req.method === "POST") {
        const ct = req.headers.get("content-type") ?? "";
        let bytes: Uint8Array;
        if (ct.includes("application/json")) {
          const body = (await req.json()) as { stub?: boolean; profileB64?: string };
          if (body.stub) {
            if (!deps.stub) return json({ error: "stub MDM disabled" }, 400);
            bytes = deps.stub.buildEnrollProfile(deps.config.publicUrl);
          } else if (body.profileB64) bytes = new Uint8Array(Buffer.from(body.profileB64, "base64"));
          else return json({ error: "expected {stub:true} or {profileB64}" }, 400);
        } else {
          bytes = new Uint8Array(await req.arrayBuffer());
        }
        await actor.enrollWithProfile(bytes);
        return json({ device: deviceSummary(deps, udid) });
      }
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
}
export { projectScreen, type ScreenModel } from "./screen.ts";
