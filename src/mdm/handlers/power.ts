import type { CommandHandler } from "./types.ts";
export const restartHandler: CommandHandler = async (ctx) => {
  ctx.snap.power = "restarting";
  ctx.snap.lockState = "locked-before-first-unlock";
  ctx.save();
  // Simulated reboot completes immediately; device comes back powered but BFU-locked.
  ctx.snap.power = "on";
  ctx.save();
  return {};
};
export const shutdownHandler: CommandHandler = async (ctx) => {
  ctx.snap.power = "off";
  ctx.save();
  return {};
};
