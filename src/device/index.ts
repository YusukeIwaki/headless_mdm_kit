// DeviceActor + DeviceRegistry (ARCH §2.1, §3, §4). One actor per device,
// serialized by a promise chain; devices run concurrently, never on threads.
// Lifecycle rules (power/sleep, enroll/unenroll, restore) follow BEHAVIOR
// §1/§6; pure transitions live in ./lifecycle.ts.
import type { Config } from "../config.ts";
import type { ConsoleAction, DeviceActor as ActorIface, DeviceEvent } from "../contracts/actor.ts";
import type { DeviceSnapshot, DeviceTemplate } from "../contracts/device.ts";
import { emptyDdmState } from "../contracts/ddm.ts";
import type { Semaphore, StreamBus } from "../core/index.ts";
import { SimulatedIdentityProvider } from "../keychain/index.ts";
import { buildAuthenticate, buildCheckOut, buildTokenUpdate, createMdmTransport, generatePushCredentials, runConnectLoop, type DeviceCtx } from "../mdm/index.ts";
import type { Repos } from "../persistence/index.ts";
import { applyProfile, parseProfile, toInstalledProfile } from "../profile/index.ts";
import { reevaluate, sendStatusReport } from "../ddm/index.ts";
import { createSnapshot, resetSnapshot } from "./factory.ts";
import { applyPowerOff, applyPowerOn, applyRestart, canConnect, normalizeOnRestore } from "./lifecycle.ts";

export interface DeviceDeps {
  repos: Repos;
  semaphore: Semaphore;
  stream: StreamBus;
  config: Config;
  /** persist + arm a timer that will enqueue {kind:"timer",timerId} on this device */
  scheduleTimer(udid: string, timerId: string, fireAt: number): void;
  cancelTimer(timerId: string): void;
  /** called after enrollment/unenroll so the push token index stays fresh */
  onEnrollmentChanged(snap: DeviceSnapshot): void;
  /** deliver any coalesced pseudo-APNs push held for this device (power-on/restore) */
  deliverPendingPush(udid: string): void;
}

const CONNECT_RETRY = "connect-retry:";
const TOKEN_RETRY = "token-update-retry:";
const DDM_FULL_REPORT = "ddm-full-report:";
const is2xx = (status: number): boolean => status >= 200 && status < 300;

export class DeviceActor implements ActorIface {
  private chain: Promise<void> = Promise.resolve();
  private retryCount = 0;
  private tokenRetryCount = 0;
  private lastNotNow = false;
  /** topic\0pushMagic of a wake already queued but not yet handled. */
  private queuedWakeKey: string | undefined;
  constructor(private snap: DeviceSnapshot, private deps: DeviceDeps) {}
  get udid(): string { return this.snap.udid; }
  snapshot(): DeviceSnapshot { return structuredClone(this.snap); }

  enqueue(ev: DeviceEvent): void {
    if (ev.kind === "wake" && this.coalesceWake(ev)) return;
    this.chain = this.chain.then(() => this.handle(ev)).catch((e) => this.log("actor.error", { event: ev.kind, error: String(e) }));
  }
  async run(ev: DeviceEvent): Promise<void> {
    if (ev.kind === "wake" && this.coalesceWake(ev)) return;
    const p = this.chain.then(() => this.handle(ev));
    this.chain = p.catch(() => {});
    await p;
  }
  /**
   * A push is only a signal (ARCH §7.1): while an identical wake is still
   * queued, duplicates change nothing — the queued Connect drains the
   * server queue either way. Wakes carrying a *different* topic/PushMagic
   * are never merged away, so a stale-magic wake can't swallow a real one.
   */
  private coalesceWake(ev: Extract<DeviceEvent, { kind: "wake" }>): boolean {
    const key = `${ev.topic}\0${ev.pushMagic}`;
    if (this.queuedWakeKey === key) {
      this.log("wake.coalesced", { source: ev.source, apnsId: ev.apnsId });
      return true;
    }
    this.queuedWakeKey = key;
    return false;
  }

  private log(kind: string, detail: Record<string, unknown> = {}): void {
    const rec = this.deps.repos.events.add(this.udid, kind, detail);
    this.deps.stream.publish({ type: "event", udid: this.udid, event: rec });
  }
  private save(): void {
    this.deps.repos.devices.save(this.snap);
    this.deps.stream.publish({ type: "device", udid: this.udid });
  }
  private ctx(): DeviceCtx {
    const self = this;
    return {
      snap: this.snap,
      save: () => self.save(),
      log: (k, d) => self.log(k, d),
      transport: () => createMdmTransport(() => self.snap.enrollment, {
        semaphore: self.deps.semaphore, tlsInsecure: self.deps.config.tlsInsecure,
        log: (k, d) => self.log(k, d),
      }),
      // Handlers already run on this actor's chain (via the Connect loop),
      // so they must use the inline enrollment path, not the queued one.
      enrollWithProfile: (bytes) => self.doEnrollWithProfile(bytes),
      unenroll: () => self.unenroll(),
    };
  }

  /**
   * External .mobileconfig install (console/API). Serialized through the
   * actor chain so a wake/enroll race can't interleave with Connect work.
   */
  async enrollWithProfile(bytes: Uint8Array): Promise<void> {
    const p = this.chain.then(() => this.doEnrollWithProfile(bytes));
    this.chain = p.catch(() => {});
    await p;
  }

  /** Enrollment path when the profile carries com.apple.mdm (ARCH §4). Must run on the chain. */
  private async doEnrollWithProfile(bytes: Uint8Array): Promise<void> {
    const s = this.snap;
    const parsed = parseProfile(bytes);
    if (parsed.isEncrypted) throw new Error("Encrypted profiles are unsupported (ARCH U-05)");
    if (!parsed.mdmPayload) {
      applyProfile(s, toInstalledProfile(parsed, bytes, "local"), parsed);
      this.save();
      this.log("profile.installed", { identifier: String(parsed.top.PayloadIdentifier ?? "") });
      return;
    }
    const mdm = parsed.mdmPayload;
    const serverUrl = String(mdm.ServerURL ?? "");
    const topic = String(mdm.Topic ?? "");
    if (!serverUrl || !topic) throw new Error("MDM payload missing ServerURL/Topic");
    // DM:mdm/profiles/com.apple.mdm.yaml — "The topic must begin with the
    // 'com.apple.mgmt.' prefix."
    if (!topic.startsWith("com.apple.mgmt.")) throw new Error(`MDM Topic must begin with com.apple.mgmt. (got ${topic})`);
    // B-ENR-03 (mdmb ValidateProfileInstall): a fresh enrollment while
    // already enrolled is rejected; re-delivery of the MDM profile itself
    // goes through the InstallProfile command path, never through here.
    if (s.enrollment) throw new Error("Already enrolled (re-enrollment rejected, mdmb rule)");
    if (!this.deps.config.allowInsecureMdmUrl && !serverUrl.startsWith("https://")) {
      throw new Error("ServerURL must be https (set SIM_ALLOW_HTTP_MDM=1 for local stub)");
    }
    // Identity: simulated SCEP/ACME in the skeleton (real client = IdentityProvider, U-04).
    if (!s.keychain.identityUuid) {
      const idPayload = parsed.identityPayloads[0] ?? { PayloadUUID: String(mdm.IdentityCertificateUUID ?? crypto.randomUUID().toUpperCase()) };
      const material = await new SimulatedIdentityProvider().obtainIdentity(idPayload as Record<string, unknown>);
      s.keychain = { identityUuid: material.identityUuid, privateKeyPem: material.privateKeyPem, publicKeyPem: material.publicKeyPem };
      this.log("keychain.identity-simulated", { uuid: material.identityUuid, via: String((idPayload as Record<string, unknown>).PayloadType ?? "pkcs12/none") });
    }
    const creds = generatePushCredentials();
    s.enrollment = {
      topic,
      serverUrl,
      checkInUrl: String(mdm.CheckInURL ?? serverUrl),
      accessRights: Number(mdm.AccessRights ?? 8191),
      signMessage: Boolean(mdm.SignMessage),
      checkOutWhenRemoved: Boolean(mdm.CheckOutWhenRemoved),
      serverCapabilities: (mdm.ServerCapabilities as string[] | undefined) ?? [],
      identityCertificateUuid: mdm.IdentityCertificateUUID as string | undefined,
      profileIdentifier: String(parsed.top.PayloadIdentifier ?? ""),
      ...creds,
    };
    if (mdm.EnrollmentMode === "BYOD") { s.enrollmentType = "user"; s.enrollmentId ??= crypto.randomUUID().toUpperCase(); }
    s.state = "enrolling"; // B-ST-01: Authenticate..TokenUpdate window
    this.save();
    // Index the token already while enrolling: the server learns it from the
    // TokenUpdate below and may push immediately; the pseudo-APNs holds the
    // push until state reaches "enrolled" instead of answering 410.
    this.deps.onEnrollmentChanged(this.snapshot());
    const transport = this.ctx().transport();
    try {
      const auth = await transport.checkIn(buildAuthenticate(s));
      this.log("checkin.authenticate", { status: auth.status });
      if (!is2xx(auth.status)) throw new Error(`Authenticate failed: HTTP ${auth.status}`);
      const tok = await transport.checkIn(buildTokenUpdate(s));
      this.log("checkin.tokenupdate", { status: tok.status });
      if (!is2xx(tok.status)) throw new Error(`TokenUpdate failed: HTTP ${tok.status}`);
    } catch (e) {
      const failedToken = s.enrollment.tokenHex.toLowerCase();
      s.state = "created"; // B-ST-01 rollback
      s.enrollment = undefined;
      this.save();
      this.deps.onEnrollmentChanged(this.snapshot());
      this.deps.repos.push.takePending(failedToken); // pushes for a dead enrollment die with it
      this.log("enroll.failed", { error: String(e), unauthorized: String(e).includes("401") });
      throw e;
    }
    applyProfile(s, toInstalledProfile(parsed, bytes, "local"), parsed);
    s.state = "enrolled";
    this.save();
    this.deps.onEnrollmentChanged(this.snapshot());
    this.log("enroll.complete", { serverUrl, topic: s.enrollment.topic });
    this.deps.deliverPendingPush(this.udid); // pushes that arrived while enrolling
  }

  /** Drop enrollment locally: profile, DDM, keychain identity, held push, timers. */
  private clearEnrollmentLocal(reason: string, logKind = "unenroll.complete"): void {
    const s = this.snap;
    if (!s.enrollment) return;
    const tokenHex = s.enrollment.tokenHex.toLowerCase();
    const profileId = s.enrollment.profileIdentifier;
    s.profiles = s.profiles.filter((p) => p.payloadIdentifier !== profileId);
    s.enrollment = undefined;
    s.ddmEnabled = false; // B-DDM-18
    s.ddm = emptyDdmState();
    s.pendingResult = undefined;
    s.keychain = {}; // the MDM identity belongs to the removed profile
    s.state = "created";
    this.deps.repos.push.takePending(tokenHex);
    for (const prefix of [CONNECT_RETRY, TOKEN_RETRY, DDM_FULL_REPORT]) this.deps.cancelTimer(`${prefix}${this.udid}`);
    this.save();
    this.deps.onEnrollmentChanged(this.snapshot());
    this.log(logKind, { reason });
  }

  /** B-ENR-17: profile removal -> best-effort CheckOut -> wipe enrollment. */
  private async unenroll(): Promise<void> {
    const s = this.snap;
    if (!s.enrollment) return;
    const mdmProfile = s.profiles.find((p) => p.payloadIdentifier === s.enrollment!.profileIdentifier);
    if (mdmProfile?.removalDisallowed) {
      this.log("unenroll.refused-removal-disallowed", { identifier: mdmProfile.payloadIdentifier });
      throw new Error("MDM profile removal is disallowed (PayloadRemovalDisallowed)");
    }
    s.state = "unenrolling";
    this.save(); // persist the transition intent before any send (§6.3)
    this.log("unenroll.start", { checkOut: s.enrollment.checkOutWhenRemoved });
    if (s.enrollment.checkOutWhenRemoved) {
      try {
        const res = await this.ctx().transport().checkIn(buildCheckOut(s));
        this.log("checkin.checkout", { status: res.status });
      } catch (e) { this.log("checkin.checkout-failed-ignored", { error: String(e) }); } // best-effort, no resend
    }
    this.clearEnrollmentLocal("profile-removed");
  }

  /** B-ENR-18: a 401 from CheckIn means "no longer managed" — remove locally, no CheckOut. */
  private forceUnenrollLocal(reason: string): void {
    if (!this.snap.enrollment) return;
    this.snap.state = "unenrolling";
    this.save();
    this.clearEnrollmentLocal(reason, "unenroll.forced");
  }

  private backoffMs(attempt: number): number {
    return Math.min(60_000, 1000 * 2 ** attempt);
  }

  private async sendTokenUpdate(manual: boolean): Promise<void> {
    const s = this.snap;
    if (!canConnect(s)) { this.log("checkin.tokenupdate-skipped", { state: s.state, power: s.power }); return; }
    try {
      const res = await this.ctx().transport().checkIn(buildTokenUpdate(s));
      this.log("checkin.tokenupdate", { status: res.status, manual });
      if (res.status === 401) { this.forceUnenrollLocal("tokenupdate-401"); return; }
      if (is2xx(res.status)) { this.tokenRetryCount = 0; return; }
      throw new Error(`TokenUpdate failed: HTTP ${res.status}`);
    } catch (e) {
      // B-ERR-06: TokenUpdate is a retry target (unlike CheckOut).
      this.tokenRetryCount++;
      const delay = this.backoffMs(this.tokenRetryCount);
      this.deps.scheduleTimer(this.udid, `${TOKEN_RETRY}${this.udid}`, Date.now() + delay);
      this.log("checkin.tokenupdate-retry-scheduled", { error: String(e), delayMs: delay });
    }
  }

  private async connectNow(): Promise<void> {
    const s = this.snap;
    if (!canConnect(s)) return;
    const tokenBefore = s.enrollment!.tokenHex.toLowerCase();
    const profileBefore = s.enrollment!.profileIdentifier;
    const outcome = await runConnectLoop(this.ctx());
    this.lastNotNow = outcome.lastStatusNotNow;
    if (!s.enrollment || s.enrollment.tokenHex.toLowerCase() !== tokenBefore) {
      // The loop dropped/rotated the enrollment (Connect 401 per B-ENR-18,
      // or EraseDevice): the registry token index and any held push for the
      // old token must not outlive it.
      this.deps.repos.push.takePending(tokenBefore);
      if (!s.enrollment) {
        s.pendingResult = undefined; // undeliverable without a server (e.g. EraseDevice's own result)
        // The 401 path in the Connect loop only drops the enrollment record;
        // B-ENR-18 also removes the MDM profile and its identity (EraseDevice
        // already reset both, so these are no-ops there).
        s.profiles = s.profiles.filter((p) => p.payloadIdentifier !== profileBefore);
        s.keychain = {};
        if (s.ddmEnabled) { s.ddmEnabled = false; s.ddm = emptyDdmState(); }
        for (const prefix of [TOKEN_RETRY, DDM_FULL_REPORT]) this.deps.cancelTimer(`${prefix}${this.udid}`);
        this.retryCount = 0;
        this.log("lifecycle.enrollment-lost-during-connect", { state: s.state });
      }
      this.deps.onEnrollmentChanged(this.snapshot());
    }
    if (outcome.retry && s.enrollment) {
      this.retryCount++;
      const delay = this.backoffMs(this.retryCount);
      this.deps.scheduleTimer(this.udid, `${CONNECT_RETRY}${this.udid}`, Date.now() + delay);
      this.log("mdm.retry-scheduled", { delayMs: delay });
    } else this.retryCount = 0;
    this.save();
  }

  /** Boot sequence after power-on/restart: resend a retained result, then take held pushes (B-ST-07/08). */
  private async bootSequence(): Promise<void> {
    const s = this.snap;
    if (s.pendingResult && canConnect(s)) await this.connectNow();
    this.deps.deliverPendingPush(this.udid);
  }

  private async handleRestore(): Promise<void> {
    const s = this.snap;
    const { repairs, clearedTokenHex } = normalizeOnRestore(s);
    if (repairs.length > 0) {
      if (clearedTokenHex) this.deps.repos.push.takePending(clearedTokenHex);
      for (const prefix of [CONNECT_RETRY, TOKEN_RETRY, DDM_FULL_REPORT]) {
        if (!s.enrollment) this.deps.cancelTimer(`${prefix}${this.udid}`);
      }
      this.save();
      this.deps.onEnrollmentChanged(this.snapshot());
      this.log("restore.normalized", { repairs });
    }
    if (s.pendingResult && canConnect(s)) await this.connectNow();
    this.deps.deliverPendingPush(this.udid); // no-op while off/held
    if (s.ddmEnabled && s.enrollment && s.state === "enrolled") {
      this.deps.scheduleTimer(this.udid, `${DDM_FULL_REPORT}${this.udid}`, Date.now() + this.deps.config.ddmFullReportMs);
    }
  }

  private async handle(ev: DeviceEvent): Promise<void> {
    const s = this.snap;
    switch (ev.kind) {
      case "wake": {
        this.queuedWakeKey = undefined; // now being handled; new wakes may queue again
        if (s.power !== "on") { this.log("wake.ignored-power-off", { power: s.power, source: ev.source }); return; }
        if (!s.enrollment) { this.log("wake.ignored-not-enrolled", { source: ev.source }); return; }
        if (s.state !== "enrolled") { this.log("wake.ignored-state", { state: s.state, source: ev.source }); return; } // B-ST-02
        // B-PSH-03: only the current enrollment's topic + PushMagic wake us;
        // anything else (stale profile, foreign topic) is silently dropped —
        // no Connect, nothing leaves the device. The log is a local record.
        if (ev.topic && ev.topic !== s.enrollment.topic) { this.log("wake.ignored-topic-mismatch", { source: ev.source }); return; }
        if (ev.pushMagic !== s.enrollment.pushMagic) { this.log("wake.ignored-pushmagic-mismatch", { source: ev.source }); return; }
        this.log("wake", { source: ev.source, apnsId: ev.apnsId });
        await this.connectNow();
        return;
      }
      case "restore": return this.handleRestore();
      case "timer": {
        if (ev.timerId.startsWith(CONNECT_RETRY)) {
          if (canConnect(s)) await this.connectNow();
          else this.log("timer.skipped", { timerId: ev.timerId, state: s.state, power: s.power });
        } else if (ev.timerId.startsWith(TOKEN_RETRY)) {
          await this.sendTokenUpdate(false);
        } else if (ev.timerId.startsWith(DDM_FULL_REPORT)) {
          if (!s.ddmEnabled || !s.enrollment) { this.log("timer.dropped", { timerId: ev.timerId }); return; }
          if (s.power === "on" && s.state === "enrolled") await sendStatusReport(this.ctx(), { full: true });
          this.deps.scheduleTimer(this.udid, ev.timerId, Date.now() + this.deps.config.ddmFullReportMs);
        }
        return;
      }
      case "action": return this.handleAction(ev.action);
    }
  }

  private async handleAction(action: ConsoleAction): Promise<void> {
    const s = this.snap;
    // A powered-off (or mid-restart) device runs no daemon and has no user:
    // only simulator-level power/reset operations apply.
    if (s.power !== "on" && action.type !== "power" && action.type !== "restart-sim" && action.type !== "reset") {
      this.log("action.ignored-power-off", { action: action.type, power: s.power });
      return;
    }
    switch (action.type) {
      case "wake":
        if (s.enrollment) return this.handle({ kind: "wake", topic: s.enrollment.topic, pushMagic: s.enrollment.pushMagic, source: "manual" });
        return;
      case "token-update": return this.sendTokenUpdate(true);
      case "lock":
        // Locking a BFU device keeps it BFU (it was never unlocked yet).
        if (s.lockState !== "locked-before-first-unlock") s.lockState = "locked";
        break;
      case "unlock": {
        const wasBfu = s.lockState === "locked-before-first-unlock";
        s.lockState = "unlocked";
        s.os.lockMessage = undefined;
        this.save();
        if ((wasBfu || this.lastNotNow) && canConnect(s)) await this.connectNow(); // B-CON-07 self-poll
        this.deps.deliverPendingPush(this.udid); // activity releases priority-1 held pushes
        this.log("action", { action: action.type });
        return;
      }
      case "set-passcode":
        s.passcodePresent = action.present;
        s.passcodeCompliant = action.compliant ?? action.present;
        break;
      case "power": {
        if (action.power === "off") {
          applyPowerOff(s);
          this.save();
          this.log("lifecycle.power-off", {});
          this.log("action", { action: action.type });
          return;
        }
        if (s.power === "on") { // already on: no reboot, just take held pushes
          this.deps.deliverPendingPush(this.udid);
          this.log("action", { action: action.type });
          return;
        }
        applyPowerOn(s);
        this.save();
        this.log("lifecycle.power-on", { lockState: s.lockState });
        await this.bootSequence();
        this.log("action", { action: action.type });
        return;
      }
      case "restart-sim": {
        applyRestart(s);
        this.save();
        this.log("lifecycle.restart", { lockState: s.lockState });
        await this.bootSequence();
        this.log("action", { action: action.type });
        return;
      }
      case "unenroll": return this.unenroll();
      case "reset": {
        const oldToken = s.enrollment?.tokenHex.toLowerCase();
        resetSnapshot(s);
        if (oldToken) this.deps.repos.push.takePending(oldToken);
        for (const prefix of [CONNECT_RETRY, TOKEN_RETRY, DDM_FULL_REPORT]) this.deps.cancelTimer(`${prefix}${this.udid}`);
        this.retryCount = 0;
        this.tokenRetryCount = 0;
        this.lastNotNow = false;
        this.save();
        this.deps.onEnrollmentChanged(this.snapshot());
        this.log("lifecycle.reset", {});
        this.log("action", { action: action.type });
        return;
      }
      case "ddm-sync": {
        // Real flow is push -> Connect -> DeclarativeManagement command; the
        // console shortcut just wakes the device (stub queues the command).
        if (canConnect(s)) await this.connectNow();
        return;
      }
      case "set-os-version":
        s.os.osVersion = action.osVersion;
        if (action.buildVersion) s.os.buildVersion = action.buildVersion;
        break;
    }
    this.save();
    if (s.ddmEnabled) { reevaluate(this.ctx()); await sendStatusReport(this.ctx()); }
    this.log("action", { action: action.type });
  }
}

export class DeviceRegistry {
  private actors = new Map<string, DeviceActor>();
  private tokenIndex = new Map<string, string>(); // tokenHex(lowercase) -> udid
  constructor(private deps: DeviceDeps) {}

  create(template: DeviceTemplate = {}): DeviceActor {
    const snap = createSnapshot(template);
    this.deps.repos.devices.save(snap);
    const actor = new DeviceActor(snap, this.deps);
    this.actors.set(snap.udid, actor);
    this.deps.repos.events.add(snap.udid, "device.created", { productName: snap.os.productName });
    this.deps.stream.publish({ type: "device", udid: snap.udid });
    return actor;
  }
  get(udid: string): DeviceActor | undefined { return this.actors.get(udid); }
  all(): DeviceActor[] { return [...this.actors.values()]; }
  delete(udid: string): boolean {
    const a = this.actors.get(udid);
    if (!a) return false;
    const snap = a.snapshot();
    if (snap.enrollment) {
      const tokenHex = snap.enrollment.tokenHex.toLowerCase();
      this.tokenIndex.delete(tokenHex);
      this.deps.repos.push.takePending(tokenHex); // held pushes die with the device
    }
    for (const t of this.deps.repos.timers.all()) if (t.udid === udid) this.deps.cancelTimer(t.id);
    this.actors.delete(udid);
    this.deps.repos.devices.delete(udid);
    this.deps.stream.publish({ type: "device-removed", udid });
    return true;
  }
  findByToken(tokenHex: string): DeviceActor | undefined {
    const udid = this.tokenIndex.get(tokenHex.toLowerCase());
    return udid ? this.actors.get(udid) : undefined;
  }
  indexEnrollment(snap: DeviceSnapshot): void {
    for (const [tok, udid] of this.tokenIndex) if (udid === snap.udid) this.tokenIndex.delete(tok);
    if (snap.enrollment) this.tokenIndex.set(snap.enrollment.tokenHex.toLowerCase(), snap.udid);
  }
  /** Restore all persisted devices (interrupt/resume, ARCH §6.3). */
  restoreAll(): DeviceActor[] {
    for (const snap of this.deps.repos.devices.all()) {
      const actor = new DeviceActor(snap, this.deps);
      this.actors.set(snap.udid, actor);
      this.indexEnrollment(snap);
    }
    for (const actor of this.actors.values()) actor.enqueue({ kind: "restore" });
    return this.all();
  }
}
export { createSnapshot, resetSnapshot } from "./factory.ts";
export * from "./lifecycle.ts";
