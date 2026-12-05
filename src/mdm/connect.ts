// Connect loop + CommandDispatcher (ARCH §5.3). Result is persisted as
// pendingResult BEFORE the PUT that reports it; cleared once a 2xx arrives.
import type { DeviceCtx } from "./context.ts";
import { ACCESS_RIGHTS, COMMAND_HANDLERS, NOTNOW_EXEMPT, SUPERVISED_REQUIRED } from "./handlers/index.ts";
import { errorChain, type ConnectReport, type MdmCommand } from "../contracts/mdm.ts";
import { jsonSafeToPlist, plistToJsonSafe } from "../plist/index.ts";

export interface ConnectOutcome { retry: boolean; lastStatusNotNow: boolean; commandsHandled: number }

function baseReport(ctx: DeviceCtx, status: ConnectReport["Status"], commandUuid?: string): ConnectReport {
  const s = ctx.snap;
  const r: ConnectReport = { Status: status, ...(commandUuid ? { CommandUUID: commandUuid } : {}) };
  if (s.enrollmentType === "user") r.EnrollmentID = s.enrollmentId ?? s.udid; else r.UDID = s.udid;
  return r;
}

// Decision order (BEHAVIOR B-CON-09, ARCH §5.3): format -> unknown ->
// supervised/AccessRights -> NotNow conditions -> handler.
export async function dispatchCommand(ctx: DeviceCtx, cmd: MdmCommand): Promise<ConnectReport> {
  const s = ctx.snap;
  const type = cmd.Command?.RequestType;
  if (!cmd.CommandUUID || typeof cmd.CommandUUID !== "string" || !type || typeof type !== "string"
      || !cmd.Command || typeof cmd.Command !== "object" || Array.isArray(cmd.Command)) {
    return { ...baseReport(ctx, "CommandFormatError", typeof cmd.CommandUUID === "string" ? cmd.CommandUUID : undefined),
      ErrorChain: errorChain(12000, "MCMDMErrorDomain", "Malformed command: missing CommandUUID/RequestType") };
  }
  const handler = COMMAND_HANDLERS[type];
  if (!handler) {
    return { ...baseReport(ctx, "Error", cmd.CommandUUID),
      ErrorChain: errorChain(12021, "MCMDMErrorDomain", `Unknown command: ${type}`) };
  }
  if (SUPERVISED_REQUIRED.has(type) && !s.supervised) {
    return { ...baseReport(ctx, "Error", cmd.CommandUUID),
      ErrorChain: errorChain(12023, "MCMDMErrorDomain", `${type} requires a supervised device`) };
  }
  const need = ACCESS_RIGHTS[type];
  if (need && s.enrollment && (s.enrollment.accessRights & need) === 0) {
    return { ...baseReport(ctx, "Error", cmd.CommandUUID),
      ErrorChain: errorChain(12022, "MCMDMErrorDomain", `AccessRights ${need} required for ${type}`) };
  }
  // NotNow (B-CON-07/08): before-first-unlock, or Setup Assistant
  // (AwaitingConfiguration) for non-exempt commands. DeviceConfigured ends
  // the awaiting state so it must run; supervised devices may install apps
  // during Setup Assistant (B-CMD-18, iOS 16+).
  const inSetupAssistant = s.awaitingConfiguration && type !== "DeviceConfigured"
    && !(type === "InstallApplication" && s.supervised);
  if (!NOTNOW_EXEMPT.has(type)
      && (s.lockState === "locked-before-first-unlock" || inSetupAssistant)) {
    return baseReport(ctx, "NotNow", cmd.CommandUUID);
  }
  try {
    const partial = await handler(ctx, cmd.Command);
    const report: ConnectReport = { ...baseReport(ctx, (partial.Status as ConnectReport["Status"]) ?? "Acknowledged", cmd.CommandUUID), ...partial, CommandUUID: cmd.CommandUUID, Status: partial.Status ?? "Acknowledged" };
    // B-ERR-01: Status=Error must always carry an ErrorChain.
    if (report.Status === "Error" && !report.ErrorChain) {
      report.ErrorChain = errorChain(12998, "SimMDMErrorDomain", `${type} failed`);
    }
    return report;
  } catch (e) {
    // mdmb behavior: handler exceptions become Error + ErrorChain, loop continues.
    ctx.log("mdm.handler-error", { type, error: String(e) });
    return { ...baseReport(ctx, "Error", cmd.CommandUUID),
      ErrorChain: errorChain(12999, "SimMDMErrorDomain", String(e)) };
  }
}

export async function runConnectLoop(ctx: DeviceCtx): Promise<ConnectOutcome> {
  const s = ctx.snap;
  const outcome: ConnectOutcome = { retry: false, lastStatusNotNow: false, commandsHandled: 0 };
  if (!s.enrollment || s.power === "off") return outcome;
  let report: ConnectReport = s.pendingResult
    ? (jsonSafeToPlist(s.pendingResult) as ConnectReport)
    : baseReport(ctx, "Idle");
  for (let i = 0; i < 100; i++) {
    let res: { status: number; command: MdmCommand | null };
    try {
      res = await ctx.transport().connect(report);
    } catch (e) {
      ctx.log("mdm.connect-failed", { error: String(e) });
      outcome.retry = true;
      return outcome;
    }
    if (res.status === 401) { // server says: no longer managed -> remove MDM profile
      ctx.log("mdm.unauthorized-unenroll", {});
      s.enrollment = undefined;
      s.state = "created";
      s.pendingResult = undefined;
      ctx.save();
      return outcome;
    }
    if (res.status < 200 || res.status >= 300) {
      ctx.log("mdm.connect-http-error", { status: res.status });
      outcome.retry = Boolean(s.pendingResult);
      return outcome;
    }
    // The report we just sent was accepted (2xx): drop the retained copy.
    if (s.pendingResult && report.CommandUUID === (s.pendingResult as ConnectReport).CommandUUID) {
      s.pendingResult = undefined;
      ctx.save();
    }
    outcome.lastStatusNotNow = report.Status === "NotNow";
    if (!res.command) return outcome; // 200 + empty body: queue drained
    ctx.log("mdm.command", { type: res.command.Command.RequestType, uuid: res.command.CommandUUID });
    const result = await dispatchCommand(ctx, res.command);
    outcome.commandsHandled++;
    s.pendingResult = plistToJsonSafe(result) as Record<string, unknown>; // persist BEFORE send
    ctx.save();
    ctx.log("mdm.result", { type: res.command.Command.RequestType, status: result.Status, uuid: result.CommandUUID });
    report = result;
    // EraseDevice wipes enrollment; the retained result cannot be delivered — stop.
    if (!s.enrollment) return outcome;
  }
  ctx.log("mdm.connect-loop-limit", {});
  return outcome;
}
