import type { CommandHandler } from "./types.ts";
import { profileListEntry } from "../../profile/index.ts";
export const handler: CommandHandler = async (ctx, cmd) => {
  const list = ctx.snap.profiles
    .filter((p) => !cmd.ManagedOnly || p.source === "mdm")
    .map(profileListEntry);
  return { ProfileList: list };
};
