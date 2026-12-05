import type { DeviceCtx } from "../context.ts";
import type { ConnectReport, PlistDict } from "../../contracts/mdm.ts";
/** Return partial report keys; dispatcher fills Status=Acknowledged by default. */
export type CommandHandler = (ctx: DeviceCtx, command: PlistDict) => Promise<Partial<ConnectReport>>;
