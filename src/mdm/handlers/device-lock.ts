import type { CommandHandler } from "./types.ts";
export const handler: CommandHandler = async (ctx, cmd) => {
  ctx.snap.lockState = "locked";
  ctx.snap.os.lockMessage = cmd.Message as string | undefined;
  ctx.snap.os.lockPhoneNumber = cmd.PhoneNumber as string | undefined;
  ctx.save();
  return cmd.Message ? { MessageResult: ctx.snap.os.lockMessage } : {};
};
