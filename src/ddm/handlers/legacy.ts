import type { DeclarationHandler } from "./types.ts";
import { applyProfile, parseProfile, toInstalledProfile } from "../../profile/index.ts";
import { getExtra, setExtra, EXTRA_LEGACY_DATA, EXTRA_LEGACY_PROFILES } from "../state.ts";
// com.apple.configuration.legacy (apply: multiple) — installs an MDMv1 profile
// through the profile engine (ARCH §8 legacy delegation). The profile bytes are
// fetched during sync (ProfileURL GET or ProfileAssetReference data asset) by
// src/ddm/assets.ts and cached in extra; this sync handler only installs what
// is already fetched. Schema constraints honoured
// (declarative/declarations/configurations/legacy.yaml notes):
// - the profile may not contain com.apple.mdm / com.apple.declarations payloads
// - takeover of an MDM-installed profile requires PayloadIdentifier/PayloadUUID
//   and the payload (Type, Identifier, UUID) sequence to match, else the
//   configuration is invalid and not applied; on a match the existing profile
//   is kept (not reinstalled) and control transfers to DDM.
export interface LegacyProfileRecord { payloadIdentifier: string; payloadUuid: string; interactive?: boolean; visibleName?: string }

export const handler: DeclarationHandler = (snap, decl) => {
  const sd = snap.ddm.declarations[decl.Identifier];
  const fail = (code: string, description: string, invalid = false) => {
    if (sd) {
      sd.reasons.push({ code, description });
      sd.active = false;
      if (invalid) sd.valid = "invalid";
    }
  };
  const cache = getExtra<Record<string, { rawB64?: string; reasonCode?: string; description?: string }>>(snap, EXTRA_LEGACY_DATA, {});
  const item = cache[decl.Identifier];
  if (!item?.rawB64) {
    fail(item?.reasonCode ?? "Error.ConfigurationCannotBeApplied", item?.description ?? "legacy profile bytes not fetched yet");
    return;
  }
  const bytes = new Uint8Array(Buffer.from(item.rawB64, "base64"));
  let parsed;
  try { parsed = parseProfile(bytes); } catch (e) {
    fail("Error.ConfigurationCannotBeDeserialized", `legacy profile parse failed: ${String(e)}`, true);
    return;
  }
  if (parsed.isEncrypted) { fail("Error.ConfigurationCannotBeApplied", "encrypted legacy profiles are unsupported (ARCH U-05)"); return; }
  if (parsed.payloads.some((p) => p.PayloadType === "com.apple.mdm" || p.PayloadType === "com.apple.declarations")) {
    fail("Error.ConfigurationIsInvalid", "legacy profile contains a forbidden payload type (com.apple.mdm/com.apple.declarations)", true);
    return;
  }
  const installed = toInstalledProfile(parsed, bytes, "mdm");
  const existing = snap.profiles.find((p) => p.payloadIdentifier === installed.payloadIdentifier);
  if (existing && existing.source === "mdm") {
    const sameStructure = existing.payloadUuid === installed.payloadUuid &&
      existing.payloads.length === installed.payloads.length &&
      existing.payloads.every((pl, i) => {
        const q = installed.payloads[i];
        return pl.type === q.type && pl.identifier === q.identifier && pl.uuid === q.uuid;
      });
    if (!sameStructure) {
      fail("Error.ConfigurationIsInvalid", "DDM profile structure does not match the MDM-installed profile it would take over", true);
      return;
    }
    // Takeover: keep the existing installation untouched (schema note 1).
  } else {
    applyProfile(snap, installed, parsed);
  }
  const records = getExtra<Record<string, LegacyProfileRecord>>(snap, EXTRA_LEGACY_PROFILES, {});
  records[decl.Identifier] = { payloadIdentifier: installed.payloadIdentifier, payloadUuid: installed.payloadUuid };
  setExtra(snap, EXTRA_LEGACY_PROFILES, records);
};
