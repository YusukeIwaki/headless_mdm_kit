// DDM engine (ARCH §8, BEHAVIOR §5): CheckIn-wrapped declaration sync
// (tokens -> declaration-items -> declaration/<category>/<id> -> apply ->
// status), activation/predicate evaluation, ApplyEngine merging, per-Type
// handlers, asset prefetch, and the status channel.
// Module map: catalog.ts (schema snapshot), validate.ts (B-DDM-05),
// predicate.ts (B-DDM-07), apply.ts (B-DDM-08), assets.ts (B-DDM-11),
// status.ts (B-DDM-13/14/16), state.ts (DDM-derived snapshot extras),
// handlers/<type>.ts (B-DDM-09; everything else is generic-stored, B-DDM-10).
import type { DeviceCtx } from "../mdm/context.ts";
import type { DeviceSnapshot } from "../contracts/device.ts";
import type { CheckInMessage } from "../contracts/mdm.ts";
import {
  CATEGORY_PATH, type Declaration, type DeclarationCategory, type DeclarationItemsResponse,
  type StatusReport, type TokensResponse,
} from "../contracts/ddm.ts";
import { removeProfileByIdentifier } from "../profile/index.ts";
import { evaluatePredicate } from "./predicate.ts";
import { validateDeclaration, referencedAssetIds } from "./validate.ts";
import { applyKindOf, mergeCombined } from "./apply.ts";
import { buildStatusReport, statusItemValue } from "./status.ts";
import { prefetchAssetsAndLegacyProfiles } from "./assets.ts";
import {
  assetStates, getExtra, managedApps, setAssetStates, setExtra, setManagedApps,
  setSoftwareUpdate, EXTRA_LEGACY_PROFILES, EXTRA_TEST,
} from "./state.ts";
import type { DeclarationHandler } from "./handlers/types.ts";
import { handler as passcodeSettings } from "./handlers/passcode-settings.ts";
import { handler as appManaged } from "./handlers/app-managed.ts";
import { handler as statusSubscriptions } from "./handlers/status-subscriptions.ts";
import { handler as softwareupdateSettings } from "./handlers/softwareupdate-settings.ts";
import { handler as softwareupdateEnforcement } from "./handlers/softwareupdate-enforcement.ts";
import { handler as legacy } from "./handlers/legacy.ts";
import { handler as legacyInteractive } from "./handlers/legacy-interactive.ts";
import { handler as managementTest } from "./handlers/management-test.ts";

/** Registry: add one line per new declaration Type (ARCH §12 rule 2). Types not
 *  listed are generic-stored + effective-computed (B-DDM-10). */
export const DECLARATION_HANDLERS: Record<string, DeclarationHandler> = {
  "com.apple.configuration.passcode.settings": passcodeSettings,
  "com.apple.configuration.app.managed": appManaged,
  "com.apple.configuration.management.status-subscriptions": statusSubscriptions,
  "com.apple.configuration.softwareupdate.settings": softwareupdateSettings,
  "com.apple.configuration.softwareupdate.enforcement.specific": softwareupdateEnforcement,
  "com.apple.configuration.legacy": legacy,
  "com.apple.configuration.legacy.interactive": legacyInteractive,
  "com.apple.configuration.management.test": managementTest,
};

export { statusItemValue, clientCapabilities, managementDeclarations, buildStatusReport, SUPPORTED_STATUS_ITEMS } from "./status.ts";
export { evaluatePredicate } from "./predicate.ts";
export { validateDeclaration } from "./validate.ts";
export { mergeCombined, combineValues } from "./apply.ts";

/** ARCH §12 public interface name: current StatusReport for a snapshot (pure). */
export function collectStatus(s: DeviceSnapshot, opts: { full?: boolean } = {}): StatusReport {
  return buildStatusReport(s, opts).report;
}

function ddmCheckIn(ctx: DeviceCtx, endpoint: string, data?: unknown): Promise<{ status: number; json?: unknown }> {
  const s = ctx.snap;
  const msg: CheckInMessage = {
    MessageType: "DeclarativeManagement",
    Endpoint: endpoint,
    ...(s.enrollmentType === "user" ? { EnrollmentID: s.enrollmentId ?? s.udid } : { UDID: s.udid }),
  };
  if (data !== undefined) msg.Data = Buffer.from(JSON.stringify(data));
  return ctx.transport().checkIn(msg);
}

// ---------------------------------------------------------------------------
// Status sending
// ---------------------------------------------------------------------------
const EXTRA_LAST_STATUS_ERRORS = "ddm.lastStatusErrors";

export async function sendStatusReport(ctx: DeviceCtx, opts: { full?: boolean } = {}): Promise<void> {
  const s = ctx.snap;
  if (!s.ddmEnabled || !s.enrollment) return;
  const { report, current, changed } = buildStatusReport(s, opts);
  const errorsJson = JSON.stringify(report.Errors);
  const errorsChanged = errorsJson !== JSON.stringify(getExtra(ctx.snap, EXTRA_LAST_STATUS_ERRORS, []));
  if (!opts.full && !changed && !errorsChanged) return; // nothing new to say (B-DDM-13)
  const res = await ddmCheckIn(ctx, "status", report);
  if (res.status >= 200 && res.status < 300) {
    s.ddm.lastStatusSent = current;
    setExtra(s, EXTRA_LAST_STATUS_ERRORS, report.Errors);
    if (opts.full) s.ddm.lastFullReportAt = new Date().toISOString();
    ctx.save();
    ctx.log("ddm.status-sent", { full: Boolean(opts.full), changed, errors: report.Errors.length });
  } else {
    // Keep lastStatusSent untouched so the same diff is re-sent next time (B-ERR-06).
    ctx.log("ddm.status-failed", { status: res.status });
  }
}

// ---------------------------------------------------------------------------
// Re-evaluation: activations/predicates -> apply/un-apply (serial, idempotent)
// ---------------------------------------------------------------------------
function resetDerivedState(s: DeviceSnapshot): void {
  // Un-apply side effects of previously-active declarations; the apply phase
  // below re-derives everything from the current declaration set. This is what
  // makes "same Identifier, new ServerToken" an un-apply + re-apply (B-DDM-17).
  const legacyRecords = getExtra<Record<string, { payloadIdentifier: string }>>(s, EXTRA_LEGACY_PROFILES, {});
  for (const rec of Object.values(legacyRecords)) {
    if (rec.payloadIdentifier) removeProfileByIdentifier(s, rec.payloadIdentifier);
  }
  setExtra(s, EXTRA_LEGACY_PROFILES, undefined);
  for (const [bundleId, info] of Object.entries(managedApps(s))) {
    const idx = s.apps.findIndex((a) => a.identifier === bundleId);
    if (idx < 0) continue;
    if (info.install === "Required") s.apps.splice(idx, 1); // required installs leave with the declaration
    else { s.apps[idx].managed = false; if (s.apps[idx].state === "managed") s.apps[idx].state = "installed"; }
  }
  setManagedApps(s, {});
  s.ddm.subscriptions = [];
  s.ddm.effective = {};
  setSoftwareUpdate(s, undefined);
  setExtra(s, "ddm.softwareUpdateSettings", undefined);
  setExtra(s, EXTRA_TEST, undefined);
  // Prune asset fetch cache for declarations that are gone.
  const states = assetStates(s);
  for (const id of Object.keys(states)) if (!s.ddm.declarations[id]) delete states[id];
  setAssetStates(s, states);
  // Note: passcodeCompliant is NOT reset here — the passcode handler recomputes
  // it while a policy is active; with no policy the last value stands.
}

const byIdentifier = (a: { declaration: Declaration }, b: { declaration: Declaration }) =>
  a.declaration.Identifier.localeCompare(b.declaration.Identifier);

export function reevaluate(ctx: DeviceCtx): void {
  const s = ctx.snap;
  resetDerivedState(s);
  const all = Object.values(s.ddm.declarations);

  // (Re)validate everything: validity is a function of the declaration and the
  // current OS version, never of a previous evaluation round.
  for (const sd of all) {
    const v = validateDeclaration(sd.declaration, sd.category, s.os.osVersion);
    sd.valid = v.valid;
    sd.reasons = [...v.reasons];
    sd.active = false;
  }

  // --- Activations ---------------------------------------------------------
  const referenced = new Map<string, boolean>(); // config Identifier -> some active activation wants it
  const failedByActivation = new Set<string>(); // configs blocked by an invalid/errored activation
  for (const sd of all.filter((x) => x.category === "Activations").sort(byIdentifier)) {
    const payload = sd.declaration.Payload;
    const refs = Array.isArray(payload.StandardConfigurations) ? (payload.StandardConfigurations as string[]) : [];
    if (sd.valid !== "valid") { for (const id of refs) failedByActivation.add(id); continue; }
    let active = true;
    if (typeof payload.Predicate === "string" && payload.Predicate) {
      const r = evaluatePredicate(payload.Predicate, (n) => statusItemValue(s, n));
      if (!r.ok && r.error !== "eval") {
        active = false;
        sd.valid = "invalid"; // an unparseable predicate is a property of the declaration itself
        sd.reasons.push({
          code: r.error === "custom-operator" ? "Error.UnableToParsePredicateWithCustomOperator" : "Error.UnableToParsePredicate",
          description: r.detail, details: `Predicate=${payload.Predicate}`,
        });
        for (const id of refs) failedByActivation.add(id);
      } else if (!r.ok) {
        active = false; // transient: may succeed on a later state change, declaration stays valid
        sd.reasons.push({ code: "Error.UnableToEvaluatePredicate", description: r.detail, details: `Predicate=${payload.Predicate}` });
        for (const id of refs) failedByActivation.add(id);
      } else if (!r.value) {
        active = false;
        sd.reasons.push({ code: "Info.Predicate", details: `Predicate=${payload.Predicate}` });
      }
    }
    sd.active = active;
    const missing = refs.filter((id) => s.ddm.declarations[id]?.category !== "Configurations");
    if (missing.length) {
      sd.reasons.push({ code: "Error.MissingConfigurations", description: missing.join(", "), details: `ConfigurationIdentifiers=${missing.join(",")}` });
    }
    for (const id of refs) referenced.set(id, (referenced.get(id) ?? false) || active);
  }

  // --- Configurations: selection -------------------------------------------
  const states = assetStates(s);
  const candidates: typeof all = [];
  for (const sd of all.filter((x) => x.category === "Configurations").sort(byIdentifier)) {
    const id = sd.declaration.Identifier;
    const should = referenced.get(id);
    if (should === undefined) { sd.reasons.push({ code: "Info.NotReferencedByActivation", details: `Identifier=${id}` }); continue; }
    if (!should) {
      if (failedByActivation.has(id)) sd.reasons.push({ code: "Error.ActivationFailed", details: `Identifier=${id}` });
      continue;
    }
    if (sd.valid !== "valid") continue;
    const assetRefs = referencedAssetIds(sd.declaration);
    const missingAssets = assetRefs.filter((a) => s.ddm.declarations[a]?.category !== "Assets");
    if (missingAssets.length) {
      sd.reasons.push({ code: "Error.MissingAssets", description: missingAssets.join(", "), details: `AssetIdentifiers=${missingAssets.join(",")}` });
      continue;
    }
    const badAsset = assetRefs.find((a) => s.ddm.declarations[a].valid !== "valid" || states[a]?.status === "failed");
    if (badAsset) {
      // Referenced asset exists but is unusable （推測 mapping): configuration cannot apply yet.
      sd.reasons.push({ code: "Error.ConfigurationCannotBeApplied", description: `asset ${badAsset} unavailable: ${states[badAsset]?.description ?? "invalid asset declaration"}` });
      continue;
    }
    candidates.push(sd);
  }
  // apply:single arbitration — first Identifier wins （推測; schemas name the kind, not the tie-break).
  const singleWinners = new Set<string>();
  for (const sd of candidates) {
    if (applyKindOf(sd.declaration.Type) !== "single") continue;
    if (singleWinners.has(sd.declaration.Type)) {
      sd.reasons.push({ code: "Error.ConfigurationCannotBeApplied", description: `another ${sd.declaration.Type} declaration is already in effect (apply: single)` });
      sd.active = false;
    } else singleWinners.add(sd.declaration.Type);
  }
  const applicable = candidates.filter((sd) => applyKindOf(sd.declaration.Type) !== "single" || singleWinners.has(sd.declaration.Type) && !sd.reasons.some((r) => r.code === "Error.ConfigurationCannotBeApplied"));

  // --- Configurations: apply ------------------------------------------------
  const combinedMerged = new Map<string, Record<string, unknown>>();
  for (const sd of applicable) {
    const t = sd.declaration.Type;
    if (applyKindOf(t) === "combined" && !combinedMerged.has(t)) {
      combinedMerged.set(t, mergeCombined(t, applicable.filter((x) => x.declaration.Type === t).map((x) => x.declaration.Payload)));
    }
  }
  for (const sd of applicable) {
    const decl = sd.declaration;
    const merged = combinedMerged.get(decl.Type);
    sd.active = true;
    s.ddm.effective[decl.Identifier] = merged ?? decl.Payload;
    const h = DECLARATION_HANDLERS[decl.Type];
    if (!h) continue; // generic store + console display (B-DDM-10)
    try {
      h(s, decl, merged);
    } catch (e) {
      // One configuration's failure never blocks the others (B-DDM-06).
      sd.reasons.push({ code: "Error.ConfigurationCannotBeApplied", description: String(e) });
      sd.active = false;
      ctx.log("ddm.handler-error", { id: decl.Identifier, type: decl.Type, error: String(e) });
    }
    if (!sd.active) delete s.ddm.effective[decl.Identifier]; // handler declined (legacy fetch failure etc.)
  }

  // --- Assets ----------------------------------------------------------------
  const refsByConfigs = new Map<string, string[]>(); // asset id -> config ids referencing it
  for (const sd of all.filter((x) => x.category === "Configurations")) {
    for (const a of referencedAssetIds(sd.declaration)) {
      refsByConfigs.set(a, [...(refsByConfigs.get(a) ?? []), sd.declaration.Identifier]);
    }
  }
  for (const sd of all.filter((x) => x.category === "Assets").sort(byIdentifier)) {
    const id = sd.declaration.Identifier;
    if (sd.valid !== "valid") continue;
    const st = states[id];
    if (st?.status === "failed") {
      sd.reasons.push({ code: st.reasonCode ?? "Error.AssetCannotBeDownloaded", description: st.description });
      continue;
    }
    const referencing = refsByConfigs.get(id) ?? [];
    if (referencing.some((cid) => s.ddm.declarations[cid]?.active)) {
      sd.active = true;
      s.ddm.effective[id] = sd.declaration.Payload;
    } else if (referencing.length) {
      if (referencing.some((cid) => s.ddm.declarations[cid]?.valid === "invalid")) {
        sd.reasons.push({ code: "Error.ConfigurationFailed", details: `Identifier=${id}` });
      }
    } else {
      sd.reasons.push({ code: "Info.NotReferencedByConfiguration", details: `Identifier=${id}` });
    }
  }

  // --- Management -------------------------------------------------------------
  for (const sd of all.filter((x) => x.category === "Management")) {
    sd.active = sd.valid === "valid";
    if (sd.active) s.ddm.effective[sd.declaration.Identifier] = sd.declaration.Payload;
  }
  ctx.save();
}

// ---------------------------------------------------------------------------
// Sync: DeclarativeManagement command entry (ARCH §8 flow, B-DDM-01/02/03)
// ---------------------------------------------------------------------------
function parseTokens(v: unknown): TokensResponse | undefined {
  const t = (v as TokensResponse | undefined)?.SyncTokens?.DeclarationsToken;
  return typeof t === "string" ? (v as TokensResponse) : undefined;
}
function parseItems(v: unknown): DeclarationItemsResponse | undefined {
  const d = (v as DeclarationItemsResponse | undefined)?.Declarations;
  if (!d || typeof d !== "object") return undefined;
  return v as DeclarationItemsResponse;
}

export async function handleDeclarativeManagementCommand(
  ctx: DeviceCtx, data?: Uint8Array, opts: { fetchAsset?: (url: string) => Promise<Response> } = {},
): Promise<void> {
  const s = ctx.snap;
  if (!s.ddmEnabled) { // irreversible once enabled (removal = delete all declarations)
    s.ddmEnabled = true;
    ctx.save();
    ctx.log("ddm.enabled", {});
  }
  let tokens: TokensResponse | undefined;
  if (data && data.length) {
    try { tokens = parseTokens(JSON.parse(Buffer.from(data).toString("utf8"))); } catch { /* fall through to fetch */ }
    if (!tokens) ctx.log("ddm.command-data-invalid", {});
  }
  if (!tokens) {
    const res = await ddmCheckIn(ctx, "tokens");
    tokens = res.status === 200 ? parseTokens(res.json) : undefined;
    if (!tokens) { ctx.log("ddm.tokens-failed", { status: res.status }); return; }
  }
  if (tokens.SyncTokens.DeclarationsToken === s.ddm.declarationsToken) {
    ctx.log("ddm.sync-skip", { reason: "DeclarationsToken unchanged" });
    await sendStatusReport(ctx); // flush any pending diff while we are here
    return;
  }
  const itemsRes = await ddmCheckIn(ctx, "declaration-items");
  const items = itemsRes.status === 200 ? parseItems(itemsRes.json) : undefined;
  if (!items) { ctx.log("ddm.items-failed", { status: itemsRes.status }); return; }

  const wanted = new Map<string, { category: DeclarationCategory; serverToken: string }>();
  (Object.keys(items.Declarations) as DeclarationCategory[]).forEach((cat) => {
    for (const e of items.Declarations[cat] ?? []) {
      if (e && typeof e.Identifier === "string") wanted.set(e.Identifier, { category: cat, serverToken: String(e.ServerToken ?? "") });
    }
  });
  // Delete declarations no longer in the manifest (un-apply happens in reevaluate).
  let deleted = 0;
  for (const id of Object.keys(s.ddm.declarations)) {
    if (!wanted.has(id)) { delete s.ddm.declarations[id]; delete s.ddm.effective[id]; deleted++; }
  }
  // Fetch new/changed in parallel; apply stays serial in reevaluate().
  let fetched = 0; let failed = 0;
  await Promise.all([...wanted.entries()].map(async ([id, w]) => {
    const cur = s.ddm.declarations[id];
    if (cur && cur.declaration.ServerToken === w.serverToken && cur.category === w.category) return;
    const res = await ddmCheckIn(ctx, `declaration/${CATEGORY_PATH[w.category]}/${id}`);
    if (res.status === 404) { delete s.ddm.declarations[id]; deleted++; return; } // server says gone (B-DDM-01)
    const decl = res.status === 200 ? (res.json as Declaration | undefined) : undefined;
    if (!decl || typeof decl !== "object" || decl.Identifier !== id) {
      failed++;
      ctx.log("ddm.declaration-failed", { id, status: res.status, identifierMismatch: Boolean(decl && decl.Identifier !== id) });
      return;
    }
    const v = validateDeclaration(decl, w.category, s.os.osVersion);
    s.ddm.declarations[id] = { category: w.category, declaration: decl, active: false, valid: v.valid, reasons: v.reasons };
    delete s.ddm.effective[id]; // new revision un-applies until reevaluate (B-DDM-17)
    fetched++;
  }));
  // Only advance the sync token when the manifest fully landed; otherwise the
  // next sync retries the missing pieces instead of silently dropping them.
  if (failed === 0) s.ddm.declarationsToken = items.DeclarationsToken ?? tokens.SyncTokens.DeclarationsToken;
  else ctx.log("ddm.sync-incomplete", { failed });
  ctx.save();
  await prefetchAssetsAndLegacyProfiles(ctx, opts.fetchAsset);
  reevaluate(ctx);
  await sendStatusReport(ctx);
  ctx.log("ddm.synced", { declarations: Object.keys(s.ddm.declarations).length, fetched, failed, deleted });
}
