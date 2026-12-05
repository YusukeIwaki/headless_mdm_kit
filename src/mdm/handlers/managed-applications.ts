import type { CommandHandler } from "./types.ts";
import { extraMap } from "./helpers.ts";

// ManagedApplicationList / Configuration / Attributes / Feedback (B-CMD-08/21/22).
// Shapes per application.managed.list.yaml and managed.application.*.yaml:
// list is a dict keyed by bundle id; Status uses the spec rangelist values.
function managedStatus(state: string, managed: boolean): string {
  if (!managed) return "UserInstalledApp";
  switch (state) {
    case "queued": return "Queued";
    case "downloading": case "installing": return "Installing";
    case "failed": return "Failed";
    case "managed": case "installed": return "Managed";
    default: return "Unknown";
  }
}

export const listHandler: CommandHandler = async (ctx, cmd) => {
  const s = ctx.snap;
  const configs = extraMap(s, "appConfigurations");
  const feedback = extraMap(s, "appFeedback");
  const flags = extraMap(s, "appManagementFlags");
  const ids = Array.isArray(cmd.Identifiers) ? (cmd.Identifiers as string[]) : undefined;
  const out: Record<string, unknown> = {};
  for (const a of s.apps) {
    if (!a.managed) continue;
    if (ids && !ids.includes(a.identifier)) continue;
    out[a.identifier] = {
      Status: managedStatus(a.state, a.managed),
      ManagementFlags: (flags[a.identifier]?.flags as number | undefined) ?? 0,
      HasConfiguration: a.identifier in configs,
      HasFeedback: a.identifier in feedback,
      IsValidated: true,
      ExternalVersionIdentifier: 1,
    };
  }
  return { ManagedApplicationList: out };
};

function pickByIdentifiers(map: Record<string, Record<string, unknown>>, cmd: Record<string, unknown>): Record<string, unknown> {
  const ids = Array.isArray(cmd.Identifiers) ? (cmd.Identifiers as string[]) : Object.keys(map);
  const out: Record<string, unknown> = {};
  for (const id of ids) if (id in map) out[id] = map[id];
  return out;
}

export const configurationHandler: CommandHandler = async (ctx, cmd) => ({
  ApplicationConfigurations: pickByIdentifiers(extraMap(ctx.snap, "appConfigurations"), cmd),
});

export const attributesHandler: CommandHandler = async (ctx, cmd) => ({
  ApplicationAttributes: pickByIdentifiers(extraMap(ctx.snap, "appAttributes"), cmd),
});

export const feedbackHandler: CommandHandler = async (ctx, cmd) => {
  const feedback = extraMap(ctx.snap, "appFeedback");
  const out = pickByIdentifiers(feedback, cmd);
  if (cmd.DeleteFeedback) {
    for (const id of Object.keys(out)) delete feedback[id];
    ctx.save();
  }
  return { ManagedApplicationFeedback: out };
};
