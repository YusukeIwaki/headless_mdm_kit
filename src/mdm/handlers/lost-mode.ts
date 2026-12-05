import type { CommandHandler } from "./types.ts";
import { cmdError } from "./helpers.ts";
export const enableHandler: CommandHandler = async (ctx, cmd) => {
  ctx.snap.lostMode = {
    enabled: true,
    message: cmd.Message as string | undefined,
    phoneNumber: cmd.PhoneNumber as string | undefined,
    footnote: cmd.Footnote as string | undefined,
  };
  ctx.snap.lockState = "locked";
  ctx.save();
  return {};
};
export const disableHandler: CommandHandler = async (ctx) => {
  ctx.snap.lostMode = { enabled: false };
  ctx.save();
  return {};
};
// PlayLostModeSound (B-CMD-31): only meaningful while Lost Mode is on.
export const playSoundHandler: CommandHandler = async (ctx) => {
  if (!ctx.snap.lostMode.enabled) {
    return cmdError(12013, "PlayLostModeSound requires MDM Lost Mode to be enabled");
  }
  ctx.log("device.lostmode-sound", {});
  return {};
};
