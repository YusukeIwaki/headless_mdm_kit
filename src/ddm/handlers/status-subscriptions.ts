import type { DeclarationHandler } from "./types.ts";
// com.apple.configuration.management.status-subscriptions
// (apply: combined, StatusItems combinetype: set-union —
// declarative/declarations/configurations/management.status-subscriptions.yaml).
// The engine merges StatusItems across declarations; the subscription set is
// exactly the names in the merged payload.
export const handler: DeclarationHandler = (snap, decl, merged) => {
  const src = merged ?? decl.Payload;
  const names = ((src.StatusItems as Array<{ Name?: unknown }> | undefined) ?? [])
    .map((i) => i?.Name)
    .filter((n): n is string => typeof n === "string" && n.length > 0);
  snap.ddm.subscriptions = [...new Set(names)];
};
