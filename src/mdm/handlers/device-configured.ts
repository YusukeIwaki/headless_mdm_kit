import type { CommandHandler } from "./types.ts";
export const handler: CommandHandler = async (ctx) => {
  ctx.snap.awaitingConfiguration = false;
  ctx.save();
  return {};
};
