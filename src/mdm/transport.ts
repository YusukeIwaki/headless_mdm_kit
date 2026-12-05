// MdmTransport (ARCH §5.1): HTTP PUT plist to CheckInURL/ServerURL.
// CheckIn Content-Type follows mdmb (U-03). mTLS client certificates and
// Mdm-Signature (CMS) are NOT implemented in the skeleton (U-04 spike pending);
// when the profile asks for SignMessage we log a warning and send unsigned.
import { buildPlist, parsePlist } from "../plist/index.ts";
import type { Semaphore } from "../core/index.ts";
import type { MdmEnrollment } from "../contracts/device.ts";
import type { CheckInMessage, CheckInResponse, ConnectReport, MdmCommand, PlistDict } from "../contracts/mdm.ts";
import type { MdmTransport } from "../contracts/transport.ts";

export interface TransportOpts {
  semaphore: Semaphore;
  tlsInsecure: boolean;
  log(kind: string, detail?: Record<string, unknown>): void;
}

export function createMdmTransport(getEnrollment: () => MdmEnrollment | undefined, opts: TransportOpts): MdmTransport {
  let warnedSign = false;
  async function put(url: string, body: Uint8Array, contentType: string): Promise<Response> {
    const enr = getEnrollment();
    if (enr?.signMessage && !warnedSign) {
      warnedSign = true;
      opts.log("transport.signmessage-unsupported", { note: "Mdm-Signature (CMS) not implemented yet — sending unsigned (ARCH U-04)" });
    }
    return opts.semaphore.run(() => fetch(url, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: body as BodyInit,
      redirect: "follow",
      ...(opts.tlsInsecure ? { tls: { rejectUnauthorized: false } } as Record<string, unknown> : {}),
    }));
  }
  return {
    async checkIn(msg: CheckInMessage): Promise<CheckInResponse> {
      const enr = getEnrollment();
      if (!enr) throw new Error("checkIn without enrollment");
      const res = await put(enr.checkInUrl || enr.serverUrl, buildPlist(msg), "application/x-apple-aspen-mdm-checkin");
      const text = await res.text();
      const out: CheckInResponse = { status: res.status, text };
      if (text) {
        try { out.json = JSON.parse(text); } catch {
          try { out.plist = parsePlist(text) as PlistDict; } catch { /* opaque body */ }
        }
      }
      return out;
    },
    async connect(report: ConnectReport): Promise<{ status: number; command: MdmCommand | null }> {
      const enr = getEnrollment();
      if (!enr) throw new Error("connect without enrollment");
      const res = await put(enr.serverUrl, buildPlist(report), "application/x-apple-aspen-mdm; charset=UTF-8");
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (res.status < 200 || res.status >= 300 || bytes.length === 0) return { status: res.status, command: null };
      const parsed = parsePlist(bytes) as PlistDict;
      if (!parsed || typeof parsed !== "object" || !parsed.Command) return { status: res.status, command: null };
      return { status: res.status, command: { CommandUUID: String(parsed.CommandUUID ?? ""), Command: parsed.Command as MdmCommand["Command"] } };
    },
  };
}
