import type { CommandHandler } from "./types.ts";
import { projectQueries } from "../query.ts";
import { formatError } from "./helpers.ts";

// DeviceInformation (B-CMD-01): Queries is required by information.device.yaml;
// unknown/forbidden keys are silently omitted by the projector, never an error.
export const handler: CommandHandler = async (ctx, cmd) => {
  const queries = cmd.Queries;
  if (!Array.isArray(queries) || queries.some((q) => typeof q !== "string")) {
    return formatError("DeviceInformation requires Queries (array of strings)");
  }
  return { QueryResponses: projectQueries(ctx.snap, queries as string[]) };
};
