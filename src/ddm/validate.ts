// Declaration validation (BEHAVIOR B-DDM-05). Reason codes and their meaning are
// from apple/device-management declarative/declarations/declarationbase.yaml
// (`reasons:` list). Validation is pure and re-run on every reevaluate() so a
// declaration's valid/reasons never go stale across OS-version changes.
//
// Judgement calls where the schemas do not spell out device behaviour (推測):
// - missing required payload key / wrong primitive shape -> Error.ConfigurationCannotBeDeserialized
// - unknown payload keys -> Error.UnknownPayloadKeys and the declaration is invalid
// - schema introduced-version newer than the (simulated) device OS, or iOS "n/a"
//   -> Error.ConfigurationNotSupported (configurations and, by analogy, other categories)
// Details objects carry the schema-named keys (Identifier/ServerToken/...) where
// declarationbase.yaml defines them — as `description` text where our frozen
// DeclarationReason type (contracts/ddm.ts) has no structured `details` field.
// (contracts/ddm.ts DeclarationReason DOES have optional `details?: string`, kept textual.)
import type { Declaration, DeclarationCategory, DeclarationReason, StoredDeclaration } from "../contracts/ddm.ts";
import { DECLARATION_TYPES } from "./catalog.ts";
import { versionAtLeast } from "./state.ts";

export interface ValidationResult { valid: StoredDeclaration["valid"]; reasons: DeclarationReason[] }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate DeclarationBase + (when the Type is in the catalog) the payload keys. */
export function validateDeclaration(decl: Declaration, category: DeclarationCategory, osVersion: string): ValidationResult {
  const reasons: DeclarationReason[] = [];
  if (!decl || typeof decl.Type !== "string" || !decl.Type ||
      typeof decl.Identifier !== "string" || !decl.Identifier ||
      typeof decl.ServerToken !== "string" || !decl.ServerToken ||
      !isPlainObject(decl.Payload)) {
    return { valid: "invalid", reasons: [{ code: "Error.InvalidPayload", description: "DeclarationBase required keys (Type/Identifier/ServerToken/Payload) missing or mistyped" }] };
  }
  const spec = DECLARATION_TYPES[decl.Type];
  if (!spec) {
    return { valid: "invalid", reasons: [{ code: "Error.UnknownDeclarationType", description: decl.Type, details: `UnknownDeclarationType=${decl.Type}` }] };
  }
  if (spec.category !== category) {
    return { valid: "invalid", reasons: [{ code: "Error.InvalidPayload", description: `Type ${decl.Type} is a ${spec.category} declaration but arrived under ${category}` }] };
  }
  // Platform/version support (schema supportedOS.iOS.introduced).
  if (spec.ios === "n/a") {
    reasons.push({ code: "Error.ConfigurationNotSupported", description: `${decl.Type} is not available on iOS`, details: `Identifier=${decl.Identifier}` });
    return { valid: "invalid", reasons };
  }
  if (spec.ios && !versionAtLeast(osVersion, spec.ios)) {
    reasons.push({ code: "Error.ConfigurationNotSupported", description: `${decl.Type} requires iOS ${spec.ios}, device runs ${osVersion}`, details: `Identifier=${decl.Identifier}` });
    return { valid: "invalid", reasons };
  }
  // Payload keys.
  const payload = decl.Payload;
  if (!spec.anyKeys) {
    const unknown = Object.keys(payload).filter((k) => !(k in spec.keys));
    if (unknown.length) {
      reasons.push({ code: "Error.UnknownPayloadKeys", description: unknown.join(", "), details: `UnknownPayloadKeys=${unknown.join(",")}` });
    }
  }
  const missing = Object.entries(spec.keys).filter(([, s]) => s.required).map(([k]) => k).filter((k) => payload[k] === undefined);
  if (missing.length) {
    reasons.push({ code: "Error.ConfigurationCannotBeDeserialized", description: `missing required payload keys: ${missing.join(", ")}` });
  }
  // Type-specific structural rules stated in the schemas' key descriptions.
  reasons.push(...structuralChecks(decl));
  return { valid: reasons.length ? "invalid" : "valid", reasons };
}

function structuralChecks(decl: Declaration): DeclarationReason[] {
  const p = decl.Payload;
  const bad = (description: string): DeclarationReason[] => [{ code: "Error.ConfigurationCannotBeDeserialized", description }];
  switch (decl.Type) {
    case "com.apple.activation.simple":
      if (!Array.isArray(p.StandardConfigurations) || p.StandardConfigurations.some((x) => typeof x !== "string")) return bad("StandardConfigurations must be an array of strings");
      if (p.Predicate !== undefined && typeof p.Predicate !== "string") return bad("Predicate must be a string");
      return [];
    case "com.apple.configuration.app.managed": {
      // "Only one of AppStoreID, BundleID, ManifestURL, or AppComposedIdentifier needs to be present."
      const ids = ["AppStoreID", "BundleID", "ManifestURL", "AppComposedIdentifier"].filter((k) => p[k] !== undefined);
      if (ids.length === 0) return bad("one of AppStoreID/BundleID/ManifestURL/AppComposedIdentifier is required");
      const install = (p.InstallBehavior as Record<string, unknown> | undefined)?.Install;
      if (install !== undefined && install !== "Optional" && install !== "Required") return bad("InstallBehavior.Install must be Optional or Required");
      return [];
    }
    case "com.apple.configuration.legacy":
    case "com.apple.configuration.legacy.interactive":
      // "One of ProfileURL or ProfileAssetReference needs to be present."
      if (p.ProfileURL === undefined && p.ProfileAssetReference === undefined) return bad("one of ProfileURL/ProfileAssetReference is required");
      return [];
    case "com.apple.configuration.management.status-subscriptions":
      if (!Array.isArray(p.StatusItems) || p.StatusItems.some((x) => !isPlainObject(x) || typeof (x as Record<string, unknown>).Name !== "string")) {
        return bad("StatusItems must be an array of {Name} dictionaries");
      }
      return [];
    case "com.apple.configuration.management.test":
      if (p.ReturnStatus !== undefined && !["Installed", "Failed", "Unlocked"].includes(p.ReturnStatus as string)) return bad("ReturnStatus must be Installed, Failed or Unlocked");
      return [];
    case "com.apple.configuration.softwareupdate.enforcement.specific":
      // TargetLocalDateTime: RFC3339 without offset/fraction, yyyy-mm-ddThh:mm:ss
      if (typeof p.TargetLocalDateTime !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(p.TargetLocalDateTime)) return bad("TargetLocalDateTime must be yyyy-mm-ddThh:mm:ss");
      if (typeof p.TargetOSVersion !== "string" || !p.TargetOSVersion) return bad("TargetOSVersion is required");
      return [];
    default:
      return [];
  }
}

/** Asset Identifiers referenced by a declaration payload (schema `assettypes:` keys). */
export function referencedAssetIds(decl: Declaration): string[] {
  const spec = DECLARATION_TYPES[decl.Type];
  if (!spec) return [];
  const out: string[] = [];
  for (const key of spec.assetKeys) {
    const v = decl.Payload[key];
    if (typeof v === "string" && v) out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string" && x) out.push(x);
  }
  return [...new Set(out)];
}
