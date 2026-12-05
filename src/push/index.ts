// Pseudo-APNs (ARCH §7): APNs-shaped HTTP ingress + in-process WakeBus.
// Header/error table follows Apple Developer Documentation
// (sending-notification-requests-to-apns / handling-notification-responses-from-apns,
// read 2026-12 for U-06):
//   200 (empty body, apns-id header) on success; errors are {reason} JSON with
//   BadDeviceToken/BadMessageId/BadExpirationDate/BadPriority/BadTopic/
//   DeviceTokenNotForTopic/BadCollapseId/InvalidPushType/MissingDeviceToken/
//   PayloadEmpty=400, BadPath=404, MethodNotAllowed=405, Unregistered=410
//   (body carries `timestamp`), PayloadTooLarge=413. Payload limit 4096 bytes.
// Simulator deviations (documented, lenient where real providers vary):
//   - provider auth (cert/token) is not checked (ARCH §7.2), so the 403 family
//     never occurs; a missing apns-topic is accepted as the enrollment's sole
//     topic, but a *wrong* topic is rejected (DeviceTokenNotForTopic).
//   - a payload containing `aps` is refused as an MDM wake (B-PSH-01) with the
//     simulator-specific reason "BadPayload" (real APNs is payload-agnostic).
// Storage coalesces to the latest push per token (APNs stores only one
// notification per token); apns-expiration=0 is delivered once and never
// stored, an omitted expiration gets APNs' ~30 day storage cap.
import type { ApnsHeaders, PushIngress, PushReceipt, WakeBus, WakeEvent } from "../contracts/push.ts";
import type { DeviceRegistry } from "../device/index.ts";
import { canReceivePush, heldReason } from "../device/lifecycle.ts";
import type { Repos } from "../persistence/index.ts";

export const APNS_MAX_PAYLOAD_BYTES = 4096;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DEFAULT_STORAGE_MS = 30 * 24 * 60 * 60 * 1000;

export type DeliverOutcome = "delivered" | "none" | "expired" | "held" | "no-device" | "not-enrolled";

export class InProcessWakeBus implements WakeBus {
  constructor(private registry: DeviceRegistry) {}
  wake(deviceUdid: string, ev: WakeEvent): void {
    this.registry.get(deviceUdid)?.enqueue({ kind: "wake", topic: ev.topic, pushMagic: ev.pushMagic, apnsId: ev.apnsId, source: ev.source });
  }
}

/**
 * Fallback wake source (ARCH §7.3 (3), I-35): periodic mdmb-style polling for
 * MDM servers that cannot aim APNs at this ingress. Goes through the same
 * WakeBus -> PushMagic verification as real pushes. Not wired into the
 * composition root yet (config/app.ts are outside this module's boundary).
 */
export class PollingWakeSource {
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private registry: DeviceRegistry, private bus: WakeBus, private intervalMs = 60_000) {}
  /** Wake every reachable enrolled device once; returns how many were woken. */
  pollOnce(): number {
    let n = 0;
    for (const actor of this.registry.all()) {
      const snap = actor.snapshot();
      if (!canReceivePush(snap) || !snap.enrollment) continue;
      this.bus.wake(snap.udid, { topic: snap.enrollment.topic, pushMagic: snap.enrollment.pushMagic, source: "poll" });
      n++;
    }
    return n;
  }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.pollOnce(), this.intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}

export class PseudoApns implements PushIngress {
  constructor(private repos: Repos, private registry: DeviceRegistry, private bus: WakeBus) {}

  async send(tokenHex: string, headers: ApnsHeaders, payload: { mdm?: unknown }): Promise<PushReceipt> {
    const apnsId = headers.apnsId ?? crypto.randomUUID();
    const fail = (status: number, reason: string): PushReceipt => {
      this.repos.push.log(tokenHex || null, null, headers.topic ?? null, apnsId, reason);
      return { ok: false, status, apnsId, reason };
    };
    // -- request-shape validation (APNs order is not documented; 推測) ------
    if (!tokenHex) return fail(400, "MissingDeviceToken");
    if (!/^[0-9a-fA-F]+$/.test(tokenHex) || tokenHex.length < 8 || tokenHex.length % 2 !== 0) {
      return fail(400, "BadDeviceToken");
    }
    if (headers.apnsId !== undefined && !UUID_RE.test(headers.apnsId)) return fail(400, "BadMessageId");
    let expirationSec: number | undefined;
    if (headers.expiration !== undefined) {
      if (!/^\d+$/.test(headers.expiration)) return fail(400, "BadExpirationDate");
      expirationSec = Number(headers.expiration);
    }
    let priority: number | undefined;
    if (headers.priority !== undefined) {
      if (!["1", "5", "10"].includes(headers.priority)) return fail(400, "BadPriority");
      priority = Number(headers.priority);
    }
    if (headers.pushType !== undefined && headers.pushType !== "mdm") return fail(400, "InvalidPushType");
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length === 0) {
      return fail(400, "PayloadEmpty");
    }
    if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > APNS_MAX_PAYLOAD_BYTES) {
      return fail(413, "PayloadTooLarge");
    }
    if ("aps" in payload) return fail(400, "BadPayload"); // B-PSH-01 (simulator-specific reason)
    if (typeof payload.mdm !== "string" || payload.mdm.length === 0) return fail(400, "PayloadEmpty");
    if (headers.topic !== undefined && !headers.topic.startsWith("com.apple.mgmt.")) return fail(400, "BadTopic");

    // -- token -> device resolution ------------------------------------------
    const actor = this.registry.findByToken(tokenHex);
    const snap = actor?.snapshot();
    if (!actor || !snap?.enrollment || snap.enrollment.tokenHex.toLowerCase() !== tokenHex.toLowerCase()) {
      // Stale token index (e.g. enrollment dropped by Connect-401 in the mdm
      // layer): repair it so later pushes stop resolving, then answer 410.
      if (actor && snap) this.registry.indexEnrollment(snap);
      return fail(410, "Unregistered");
    }
    if (headers.topic !== undefined && headers.topic !== snap.enrollment.topic) {
      this.repos.push.log(tokenHex, snap.udid, headers.topic, apnsId, "DeviceTokenNotForTopic");
      return { ok: false, status: 400, apnsId, reason: "DeviceTokenNotForTopic", udid: snap.udid };
    }
    const pushMagic = payload.mdm;
    const topic = headers.topic ?? snap.enrollment.topic;
    const receipt: PushReceipt = { ok: true, status: 200, apnsId, udid: snap.udid };

    // -- storage / delivery ----------------------------------------------------
    if (expirationSec !== undefined && expirationSec > 0 && expirationSec * 1000 <= Date.now()) {
      this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "expired-on-arrival");
      return receipt; // accepted by APNs, discarded as already expired (best-effort)
    }
    if (expirationSec === 0) {
      // Deliver once, never store. Priority 1 must not awaken the device, so
      // with no storage allowed it is dropped unless it can go right now.
      if (canReceivePush(snap) && priority !== 1) {
        this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "accepted-no-store");
        this.bus.wake(snap.udid, { topic, pushMagic, apnsId, source: "apns" });
        this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "delivered");
      } else {
        this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "dropped-expiration-0");
      }
      return receipt;
    }
    const expiresAt = expirationSec !== undefined
      ? new Date(expirationSec * 1000).toISOString()
      : new Date(Date.now() + DEFAULT_STORAGE_MS).toISOString();
    this.repos.push.setPending(tokenHex.toLowerCase(), snap.udid, pushMagic, topic, apnsId, expiresAt);
    this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "accepted");
    if (priority === 1) {
      // "Prevent awakening the device": keep stored until the device next
      // becomes active (power-on / unlock / restore call deliverPending).
      // Note: priority is not a push_pending column (frozen schema), so a
      // later deliverPending treats it as a normal held push. (推測/簡略化)
      this.repos.push.log(tokenHex, snap.udid, topic, apnsId, "held-priority-1");
      return receipt;
    }
    this.deliverPending(snap.udid);
    return receipt;
  }

  /** Deliver the coalesced pending push once if the device can receive it now. */
  deliverPending(udid: string): DeliverOutcome {
    const actor = this.registry.get(udid);
    if (!actor) return "no-device";
    const snap = actor.snapshot();
    if (!snap.enrollment) return "not-enrolled";
    const tokenHex = snap.enrollment.tokenHex.toLowerCase();
    const hasPending = this.repos.push.pendingForUdid(udid).some((p) => p.tokenHex.toLowerCase() === tokenHex);
    if (!canReceivePush(snap)) {
      if (hasPending) this.repos.push.log(tokenHex, udid, snap.enrollment.topic, null, heldReason(snap));
      return "held";
    }
    if (!hasPending) return "none";
    const pending = this.repos.push.takePending(tokenHex);
    if (!pending) { // existed a moment ago but takePending dropped it: expired
      this.repos.push.log(tokenHex, udid, snap.enrollment.topic, null, "expired");
      return "expired";
    }
    this.bus.wake(udid, { topic: pending.topic ?? snap.enrollment.topic, pushMagic: pending.pushMagic, apnsId: pending.apnsId, source: "apns" });
    this.repos.push.log(tokenHex, udid, pending.topic ?? snap.enrollment.topic, pending.apnsId ?? null, "delivered");
    return "delivered";
  }

  private apnsResponse(status: number, reason: string | undefined, apnsId: string): Response {
    const body = reason
      ? JSON.stringify(status === 410 ? { reason, timestamp: Date.now() } : { reason })
      : "";
    return new Response(body, { status, headers: { "apns-id": apnsId, "Content-Type": "application/json" } });
  }

  /** APNs-compatible HTTP ingress: POST /3/device/<token-hex> */
  async handleHttp(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const givenId = req.headers.get("apns-id") ?? undefined;
    const apnsId = givenId ?? crypto.randomUUID();
    const m = /^\/3\/device(?:\/(.*))?$/.exec(url.pathname);
    if (!m || (m[1] !== undefined && m[1].includes("/"))) return this.apnsResponse(404, "BadPath", apnsId);
    if (req.method !== "POST") {
      this.repos.push.log(m[1] ?? null, null, req.headers.get("apns-topic"), apnsId, "MethodNotAllowed");
      return this.apnsResponse(405, "MethodNotAllowed", apnsId);
    }
    const tokenHex = m[1] ?? "";
    const collapseId = req.headers.get("apns-collapse-id");
    if (collapseId !== null && new TextEncoder().encode(collapseId).byteLength > 64) {
      this.repos.push.log(tokenHex || null, null, req.headers.get("apns-topic"), apnsId, "BadCollapseId");
      return this.apnsResponse(400, "BadCollapseId", apnsId);
    }
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.byteLength > APNS_MAX_PAYLOAD_BYTES) {
      this.repos.push.log(tokenHex || null, null, req.headers.get("apns-topic"), apnsId, "PayloadTooLarge");
      return this.apnsResponse(413, "PayloadTooLarge", apnsId);
    }
    let payload: { mdm?: unknown } = {};
    if (raw.byteLength > 0) {
      try { payload = JSON.parse(new TextDecoder().decode(raw)) as { mdm?: unknown }; } catch { /* PayloadEmpty in send() */ }
    }
    const receipt = await this.send(tokenHex, {
      topic: req.headers.get("apns-topic") ?? undefined,
      pushType: req.headers.get("apns-push-type") ?? undefined,
      apnsId: givenId,
      expiration: req.headers.get("apns-expiration") ?? undefined,
      priority: req.headers.get("apns-priority") ?? undefined,
    }, payload);
    return this.apnsResponse(receipt.status, receipt.ok ? undefined : receipt.reason, receipt.apnsId);
  }

  /** Simulator-only endpoints (ARCH §7.2): POST /__sim/wake, GET /__sim/push-log, GET /__sim/push-pending */
  async handleSim(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__sim/wake" && req.method === "POST") {
      // Manual wake still passes the actor's PushMagic verification (B-PSH-05);
      // an explicit pushMagic may be given to exercise the stale-magic path.
      const body = (await req.json().catch(() => ({}))) as { udids?: string[]; pushMagic?: string; topic?: string };
      const results = (body.udids ?? []).map((udid) => {
        const actor = this.registry.get(udid);
        const snap = actor?.snapshot();
        if (!actor || !snap) return { udid, ok: false, error: "not found" };
        if (!snap.enrollment) return { udid, ok: false, error: "not enrolled" };
        if (!canReceivePush(snap)) return { udid, ok: false, error: heldReason(snap) };
        this.bus.wake(udid, {
          topic: body.topic ?? snap.enrollment.topic,
          pushMagic: body.pushMagic ?? snap.enrollment.pushMagic,
          source: "manual",
        });
        return { udid, ok: true, queued: true };
      });
      return Response.json({ results });
    }
    if (url.pathname === "/__sim/push-log" && req.method === "GET") {
      return Response.json({ log: this.repos.push.listLog(url.searchParams.get("udid") ?? undefined) });
    }
    if (url.pathname === "/__sim/push-pending" && req.method === "GET") {
      const udid = url.searchParams.get("udid");
      if (!udid) return Response.json({ error: "udid query parameter required" }, { status: 400 });
      return Response.json({ pending: this.repos.push.pendingForUdid(udid) });
    }
    return new Response("not found", { status: 404 });
  }
}
