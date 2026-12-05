import type { DeclarationHandler } from "./types.ts";
import { getExtra, setExtra, EXTRA_LEGACY_PROFILES } from "../state.ts";
import type { LegacyProfileRecord } from "./legacy.ts";
// com.apple.configuration.legacy.interactive (apply: multiple): the profile is
// *presented to the user*, who may choose to install it — so the simulator
// records the pending offer (visible via the effective payload in the console)
// and deliberately does NOT install anything. There is no console action yet
// to accept it (see unresolved).
export const handler: DeclarationHandler = (snap, decl) => {
  const records = getExtra<Record<string, LegacyProfileRecord>>(snap, EXTRA_LEGACY_PROFILES, {});
  records[decl.Identifier] = {
    payloadIdentifier: "",
    payloadUuid: "",
    interactive: true,
    visibleName: decl.Payload.VisibleName as string | undefined,
  };
  setExtra(snap, EXTRA_LEGACY_PROFILES, records);
};
