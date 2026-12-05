import type { CommandHandler } from "./types.ts";
import { cmdError, formatError, reqString, extraMap } from "./helpers.ts";

// RemoveApplication (B-CMD-20): managed apps only — removing an unmanaged or
// absent app is an Error, never a silent Acknowledged.
export const handler: CommandHandler = async (ctx, cmd) => {
  const id = reqString(cmd, "Identifier");
  if (!id) return formatError("RemoveApplication requires Identifier");
  const app = ctx.snap.apps.find((a) => a.identifier === id);
  if (!app) return cmdError(12008, `Application not installed: ${id}`);
  if (!app.managed) return cmdError(12009, `Application is not managed: ${id}`);
  ctx.snap.apps = ctx.snap.apps.filter((a) => a.identifier !== id);
  delete extraMap(ctx.snap, "appConfigurations")[id];
  delete extraMap(ctx.snap, "appAttributes")[id];
  delete extraMap(ctx.snap, "appFeedback")[id];
  ctx.save();
  return {};
};
