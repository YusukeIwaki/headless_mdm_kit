// Built-in stub MDM server (ARCH §11, adopted per U-02 recommendation):
// accepts CheckIn/Connect over real HTTP so the simulator is self-demoable,
// holds a per-device command queue and DDM declarations, and wakes devices
// through the pseudo-APNs ingress — the same path an external MDM would use.
import { createHash } from "node:crypto";
import { buildPlist, parsePlist } from "../plist/index.ts";
import type { Persistence, Repos } from "../persistence/index.ts";
import type { PseudoApns } from "../push/index.ts";
import type { Declaration, DeclarationCategory } from "../contracts/ddm.ts";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
const CATS: DeclarationCategory[] = ["Activations", "Configurations", "Assets", "Management"];
const PATH_TO_CAT: Record<string, DeclarationCategory> = { activation: "Activations", configuration: "Configurations", asset: "Assets", management: "Management" };

export interface QueuedCommand { requestType: string; [k: string]: unknown }

export class StubMdm {
  constructor(private p: Persistence, private repos: Repos, private apns: PseudoApns) {}

  // --- declarations -------------------------------------------------------
  getDeclarations(): Declaration[] {
    const raw = this.repos.kv.get("stub.declarations");
    return raw ? (JSON.parse(raw) as Declaration[]) : defaultDeclarations();
  }
  setDeclarations(decls: Declaration[]): void {
    this.repos.kv.set("stub.declarations", JSON.stringify(decls));
  }
  private declarationsToken(decls: Declaration[]): string {
    return createHash("sha256").update(JSON.stringify(decls)).digest("hex").slice(0, 32);
  }
  private categoryOf(d: Declaration): DeclarationCategory {
    if (d.Type.startsWith("com.apple.activation.")) return "Activations";
    if (d.Type.startsWith("com.apple.asset.")) return "Assets";
    if (d.Type.startsWith("com.apple.management.")) return "Management";
    return "Configurations";
  }

  // --- command queue ------------------------------------------------------
  queueCommand(udid: string, command: QueuedCommand): { commandUuid: string } {
    const uuid = crypto.randomUUID().toUpperCase();
    const now = new Date().toISOString();
    this.p.db.query("INSERT INTO stub_commands(udid,command_uuid,command,status,created_at,updated_at) VALUES(?,?,?,'queued',?,?)")
      .run(udid, uuid, JSON.stringify(command), now, now);
    return { commandUuid: uuid };
  }
  listCommands(udid?: string): Array<Record<string, unknown>> {
    const rows = (udid
      ? this.p.db.query("SELECT * FROM stub_commands WHERE udid=? ORDER BY id DESC LIMIT 100").all(udid)
      : this.p.db.query("SELECT * FROM stub_commands ORDER BY id DESC LIMIT 100").all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...r, command: JSON.parse(r.command as string), result: r.result ? JSON.parse(r.result as string) : null }));
  }
  /** Queue + push-wake via pseudo-APNs, as a real MDM server would. */
  async queueAndPush(udid: string, command: QueuedCommand): Promise<{ commandUuid: string; push: string }> {
    const { commandUuid } = this.queueCommand(udid, command);
    const enr = this.p.db.query("SELECT * FROM stub_enrollments WHERE udid=?").get(udid) as Record<string, unknown> | null;
    if (!enr?.token_hex || !enr?.push_magic) return { commandUuid, push: "no-token-yet" };
    const receipt = await this.apns.send(enr.token_hex as string, { topic: (enr.topic as string) ?? undefined, pushType: "mdm" }, { mdm: enr.push_magic as string });
    return { commandUuid, push: receipt.ok ? "sent" : `rejected:${receipt.reason}` };
  }

  // --- enrollment profile -------------------------------------------------
  buildEnrollProfile(publicUrl: string): Uint8Array {
    const identityUuid = crypto.randomUUID().toUpperCase();
    const profile = {
      PayloadType: "Configuration",
      PayloadVersion: 1,
      PayloadIdentifier: "com.example.simulator.enroll",
      PayloadUUID: crypto.randomUUID().toUpperCase(),
      PayloadDisplayName: "Simulator Stub MDM Enrollment",
      PayloadOrganization: "headless-mdm-kit simulator",
      PayloadContent: [
        {
          PayloadType: "com.apple.security.scep",
          PayloadVersion: 1,
          PayloadIdentifier: "com.example.simulator.enroll.scep",
          PayloadUUID: identityUuid,
          PayloadContent: { URL: `${publicUrl}/stub-mdm/scep`, Name: "SIMCA", Keysize: 2048, "Key Type": "RSA", Challenge: "simulator" },
        },
        {
          PayloadType: "com.apple.mdm",
          PayloadVersion: 1,
          PayloadIdentifier: "com.example.simulator.enroll.mdm",
          PayloadUUID: crypto.randomUUID().toUpperCase(),
          IdentityCertificateUUID: identityUuid,
          Topic: "com.apple.mgmt.External.simulator",
          ServerURL: `${publicUrl}/stub-mdm/connect`,
          CheckInURL: `${publicUrl}/stub-mdm/checkin`,
          AccessRights: 8191,
          SignMessage: false,
          CheckOutWhenRemoved: true,
          ServerCapabilities: ["com.apple.mdm.bootstraptoken"],
        },
      ],
    };
    return buildPlist(profile);
  }

  // --- HTTP handlers --------------------------------------------------------
  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/stub-mdm/enroll.mobileconfig" && req.method === "GET") {
        const base = url.searchParams.get("base") ?? `${url.protocol}//${url.host}`;
        return new Response(this.buildEnrollProfile(base) as BodyInit, { headers: { "Content-Type": "application/x-apple-aspen-config" } });
      }
      if (path === "/stub-mdm/checkin" && req.method === "PUT") return this.handleCheckIn(req);
      if (path === "/stub-mdm/connect" && req.method === "PUT") return this.handleConnect(req);
      if (path === "/stub-mdm/api/commands" && req.method === "POST") {
        const body = (await req.json()) as { udids: string[]; command: QueuedCommand; push?: boolean };
        const results = [];
        for (const udid of body.udids ?? []) {
          results.push({ udid, ...(body.push === false ? this.queueCommand(udid, body.command) : await this.queueAndPush(udid, body.command)) });
        }
        return json({ results });
      }
      if (path === "/stub-mdm/api/commands" && req.method === "GET") return json({ commands: this.listCommands(url.searchParams.get("udid") ?? undefined) });
      if (path === "/stub-mdm/api/declarations" && req.method === "GET") return json({ declarations: this.getDeclarations() });
      if (path === "/stub-mdm/api/declarations" && req.method === "PUT") {
        const body = (await req.json()) as { declarations: Declaration[] };
        this.setDeclarations(body.declarations ?? []);
        return json({ ok: true, count: (body.declarations ?? []).length });
      }
      if (path === "/stub-mdm/api/status" && req.method === "GET") {
        const raw = this.repos.kv.get(`stub.status.${url.searchParams.get("udid") ?? ""}`);
        return json({ status: raw ? JSON.parse(raw) : null });
      }
      if (path === "/stub-mdm/scep") return json({ error: "SCEP not served by stub; simulator uses a simulated identity (ARCH U-04)" }, 501);
      return new Response("not found", { status: 404 });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  private async handleCheckIn(req: Request): Promise<Response> {
    const msg = parsePlist(new Uint8Array(await req.arrayBuffer())) as Record<string, unknown>;
    const udid = String(msg.UDID ?? msg.EnrollmentID ?? "");
    switch (msg.MessageType) {
      case "Authenticate":
        this.repos.events.add(udid, "stub.checkin.authenticate", { topic: msg.Topic });
        return new Response("");
      case "TokenUpdate": {
        const token = msg.Token as Uint8Array | undefined;
        const tokenHex = token ? Buffer.from(token).toString("hex") : "";
        this.p.db.query(`INSERT INTO stub_enrollments(udid,token_hex,push_magic,topic,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(udid) DO UPDATE SET token_hex=excluded.token_hex, push_magic=excluded.push_magic, topic=excluded.topic, updated_at=excluded.updated_at`)
          .run(udid, tokenHex, String(msg.PushMagic ?? ""), String(msg.Topic ?? ""), new Date().toISOString());
        return new Response("");
      }
      case "CheckOut":
        this.p.db.query("DELETE FROM stub_enrollments WHERE udid=?").run(udid);
        return new Response("");
      case "DeclarativeManagement":
        return this.handleDeclarative(udid, msg);
      default:
        return new Response(""); // accept-and-ignore other check-ins (stub)
    }
  }

  private handleDeclarative(udid: string, msg: Record<string, unknown>): Response {
    const endpoint = String(msg.Endpoint ?? "");
    const decls = this.getDeclarations();
    if (endpoint === "tokens") {
      return json({ SyncTokens: { DeclarationsToken: this.declarationsToken(decls), Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z") } });
    }
    if (endpoint === "declaration-items") {
      const out: Record<string, Array<{ Identifier: string; ServerToken: string }>> = {};
      for (const c of CATS) out[c] = decls.filter((d) => this.categoryOf(d) === c).map((d) => ({ Identifier: d.Identifier, ServerToken: d.ServerToken }));
      return json({ Declarations: out, DeclarationsToken: this.declarationsToken(decls) });
    }
    const dm = /^declaration\/(activation|asset|configuration|management)\/(.+)$/.exec(endpoint);
    if (dm) {
      const found = decls.find((d) => d.Identifier === dm[2] && this.categoryOf(d) === PATH_TO_CAT[dm[1]]);
      return found ? json(found) : json({ error: "not found" }, 404);
    }
    if (endpoint === "status") {
      const data = msg.Data as Uint8Array | undefined;
      if (data) this.repos.kv.set(`stub.status.${udid}`, Buffer.from(data).toString("utf8"));
      return new Response("");
    }
    return json({ error: `unknown endpoint ${endpoint}` }, 400);
  }

  private async handleConnect(req: Request): Promise<Response> {
    const report = parsePlist(new Uint8Array(await req.arrayBuffer())) as Record<string, unknown>;
    const udid = String(report.UDID ?? report.EnrollmentID ?? "");
    if (report.CommandUUID) {
      this.p.db.query("UPDATE stub_commands SET status=?, result=?, updated_at=? WHERE command_uuid=?")
        .run(String(report.Status ?? "Unknown").toLowerCase(), JSON.stringify(report, (_k, v) => (v instanceof Uint8Array ? `<data ${v.length}>` : v)), new Date().toISOString(), String(report.CommandUUID));
    }
    if (report.Status === "NotNow") return new Response(""); // server stops; device self-polls later
    const next = this.p.db.query("SELECT * FROM stub_commands WHERE udid=? AND status='queued' ORDER BY id LIMIT 1").get(udid) as Record<string, unknown> | null;
    if (!next) return new Response(""); // 200 + empty body = queue drained
    this.p.db.query("UPDATE stub_commands SET status='delivered', updated_at=? WHERE id=?").run(new Date().toISOString(), next.id as number);
    const stored = JSON.parse(next.command as string) as { requestType: string; [k: string]: unknown };
    const { requestType, ...rest } = stored;
    const command: Record<string, unknown> = { RequestType: requestType, ...(hydrate(rest) as Record<string, unknown>) };
    if (requestType === "DeclarativeManagement" && command.Data === "__TOKENS__") {
      command.Data = Buffer.from(JSON.stringify({ SyncTokens: { DeclarationsToken: this.declarationsToken(this.getDeclarations()), Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z") } }));
    }
    return new Response(buildPlist({ CommandUUID: next.command_uuid, Command: command }) as BodyInit, {
      headers: { "Content-Type": "application/x-apple-aspen-mdm; charset=UTF-8" },
    });
  }
}

/** Console JSON -> plist values: {$data:b64} -> Buffer, {$profile: xml} etc. kept minimal. */
function hydrate(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(hydrate);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.$data === "string") return Buffer.from(o.$data, "base64");
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, hydrate(x)]));
  }
  return v;
}

/** Demo declarations: passcode policy + a managed app + subscriptions, under one activation. */
export function defaultDeclarations(): Declaration[] {
  return [
    { Type: "com.apple.configuration.passcode.settings", Identifier: "demo-passcode", ServerToken: "1",
      Payload: { MinimumLength: 6, RequireComplexPasscode: false, MaximumFailedAttempts: 10 } },
    { Type: "com.apple.configuration.app.managed", Identifier: "demo-app", ServerToken: "1",
      Payload: { BundleID: "com.example.demoapp", InstallBehavior: { Install: "Required" } } },
    { Type: "com.apple.configuration.management.status-subscriptions", Identifier: "demo-subscriptions", ServerToken: "1",
      Payload: { StatusItems: [{ Name: "passcode.is-present" }, { Name: "passcode.is-compliant" }, { Name: "app.managed.list" }, { Name: "device.operating-system.version" }] } },
    { Type: "com.apple.activation.simple", Identifier: "demo-activation", ServerToken: "1",
      Payload: { StandardConfigurations: ["demo-passcode", "demo-app", "demo-subscriptions"] } },
    { Type: "com.apple.management.organization-info", Identifier: "demo-org", ServerToken: "1",
      Payload: { Name: "Simulator Demo Org" } },
  ];
}
