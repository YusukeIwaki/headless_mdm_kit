import type { CommandHandler } from "./types.ts";
import { handleDeclarativeManagementCommand } from "../../ddm/index.ts";
export const handler: CommandHandler = async (ctx, cmd) => {
  const data = cmd.Data as Uint8Array | undefined;
  await handleDeclarativeManagementCommand(ctx, data ? new Uint8Array(data) : undefined);
  return {}; // Acknowledged
};
