// AssetFetcher (ARCH §8, BEHAVIOR B-DDM-11): downloads `Reference.DataURL`
// assets (com.apple.asset.data and credential assets share the Reference shape in
// declarative/declarations/assets/*.yaml), verifies ContentType / Size /
// Hash-SHA-256 when the server declared them, and classifies failures as
// Error.AssetCannotBe{Downloaded,Verified,Deserialized} (declarationbase.yaml).
// It also prefetches legacy-profile bytes (ProfileURL / asset-backed) so the
// synchronous apply phase never does IO.
//
// Simulator deviations （推測）: the schemas require DataURL/ProfileURL to start
// with https:// and Authentication=MDM to use the device identity certificate;
// the skeleton has no mTLS (ARCH U-04) and local stub servers are http, so both
// http and https are fetched plainly. Inline data caching is capped — larger
// assets are verified but not cached (consumers then fail to apply, loudly).
import { createHash } from "node:crypto";
import type { DeviceCtx } from "../mdm/context.ts";
import type { Declaration } from "../contracts/ddm.ts";
import { assetStates, getExtra, setAssetStates, setExtra, EXTRA_LEGACY_DATA, type DdmAssetState } from "./state.ts";

export const MAX_CACHED_ASSET_BYTES = 1024 * 1024;
export type FetchLike = (url: string) => Promise<Response>;
const defaultFetch: FetchLike = (url) => fetch(url);

interface Reference { DataURL?: unknown; ContentType?: unknown; Size?: unknown; "Hash-SHA-256"?: unknown }

/** Download + verify one URL against an (optional) Reference expectation set. */
export async function fetchAndVerify(
  url: string, reference: Reference | undefined, doFetch: FetchLike = defaultFetch,
): Promise<{ ok: true; bytes: Uint8Array; sha256: string; contentType?: string } | { ok: false; reasonCode: string; description: string }> {
  let res: Response;
  try { res = await doFetch(url); } catch (e) {
    return { ok: false, reasonCode: "Error.AssetCannotBeDownloaded", description: `GET ${url} failed: ${String(e)}` };
  }
  if (!res.ok) return { ok: false, reasonCode: "Error.AssetCannotBeDownloaded", description: `GET ${url} -> HTTP ${res.status}` };
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const contentType = res.headers.get("content-type")?.split(";")[0].trim() || undefined;
  if (typeof reference?.Size === "number" && reference.Size !== bytes.length) {
    return { ok: false, reasonCode: "Error.AssetCannotBeVerified", description: `Size ${reference.Size} != downloaded ${bytes.length}` };
  }
  const expectedHash = reference?.["Hash-SHA-256"];
  if (typeof expectedHash === "string" && expectedHash && !(typeof reference?.Size === "number" && reference.Size === 0)) {
    if (expectedHash.toLowerCase() !== sha256) {
      return { ok: false, reasonCode: "Error.AssetCannotBeVerified", description: `SHA-256 mismatch (expected ${expectedHash}, got ${sha256})` };
    }
  }
  if (typeof reference?.ContentType === "string" && reference.ContentType && contentType && contentType !== reference.ContentType) {
    return { ok: false, reasonCode: "Error.AssetCannotBeVerified", description: `ContentType ${reference.ContentType} != ${contentType}` };
  }
  return { ok: true, bytes, sha256, contentType };
}

/**
 * Fetch every stored asset declaration that is new/changed (by ServerToken) or
 * previously failed, then prefetch legacy profile bytes. Runs during sync,
 * before reevaluate(). Assets without Reference.DataURL (e.g. useridentity,
 * credential payloads carrying inline data) are marked ok without IO —
 * deserialization of credential formats is the consumer's job; failures there
 * surface as Error.AssetCannotBeDeserialized （推測 mapping).
 */
export async function prefetchAssetsAndLegacyProfiles(ctx: DeviceCtx, doFetch: FetchLike = defaultFetch): Promise<void> {
  const s = ctx.snap;
  const states = assetStates(s);
  const assets = Object.values(s.ddm.declarations).filter((sd) => sd.category === "Assets");
  await Promise.all(assets.map(async (sd) => {
    const decl: Declaration = sd.declaration;
    const prev = states[decl.Identifier];
    if (prev?.status === "ok" && prev.serverToken === decl.ServerToken) return;
    const reference = decl.Payload.Reference as Reference | undefined;
    const url = typeof reference?.DataURL === "string" ? reference.DataURL : undefined;
    if (!url) {
      states[decl.Identifier] = { serverToken: decl.ServerToken, status: "ok", fetchedAt: new Date().toISOString() };
      return;
    }
    const r = await fetchAndVerify(url, reference, doFetch);
    if (!r.ok) {
      states[decl.Identifier] = { serverToken: decl.ServerToken, status: "failed", reasonCode: r.reasonCode, description: r.description, fetchedAt: new Date().toISOString() };
      ctx.log("ddm.asset-failed", { id: decl.Identifier, reason: r.reasonCode });
      return;
    }
    const st: DdmAssetState = {
      serverToken: decl.ServerToken, status: "ok", size: r.bytes.length, sha256: r.sha256,
      contentType: r.contentType, fetchedAt: new Date().toISOString(),
      ...(r.bytes.length <= MAX_CACHED_ASSET_BYTES ? { dataB64: Buffer.from(r.bytes).toString("base64") } : {}),
    };
    states[decl.Identifier] = st;
    ctx.log("ddm.asset-fetched", { id: decl.Identifier, size: r.bytes.length, cached: Boolean(st.dataB64) });
  }));
  setAssetStates(s, states);

  // Legacy profiles: ProfileURL directly, or the referenced data asset's bytes.
  const cache = getExtra<Record<string, { rawB64?: string; serverToken?: string; reasonCode?: string; description?: string }>>(s, EXTRA_LEGACY_DATA, {});
  const legacy = Object.values(s.ddm.declarations).filter((sd) => sd.declaration.Type === "com.apple.configuration.legacy");
  await Promise.all(legacy.map(async (sd) => {
    const decl = sd.declaration;
    const prev = cache[decl.Identifier];
    if (prev?.rawB64 && prev.serverToken === decl.ServerToken) return;
    const assetRef = decl.Payload.ProfileAssetReference as string | undefined;
    if (assetRef) {
      const st = states[assetRef];
      if (st?.status === "ok" && st.dataB64) cache[decl.Identifier] = { rawB64: st.dataB64, serverToken: decl.ServerToken };
      else cache[decl.Identifier] = { serverToken: decl.ServerToken, reasonCode: "Error.ConfigurationCannotBeApplied", description: `profile asset ${assetRef} unavailable` };
      return;
    }
    const url = decl.Payload.ProfileURL as string | undefined;
    if (!url) return; // structural validation already flags this
    const r = await fetchAndVerify(url, undefined, doFetch);
    if (!r.ok) {
      cache[decl.Identifier] = { serverToken: decl.ServerToken, reasonCode: "Error.ConfigurationCannotBeApplied", description: r.description };
      ctx.log("ddm.legacy-fetch-failed", { id: decl.Identifier, description: r.description });
      return;
    }
    cache[decl.Identifier] = { rawB64: Buffer.from(r.bytes).toString("base64"), serverToken: decl.ServerToken };
    ctx.log("ddm.legacy-fetched", { id: decl.Identifier, size: r.bytes.length });
  }));
  // Drop cache entries for declarations that no longer exist.
  for (const id of Object.keys(cache)) if (!s.ddm.declarations[id]) delete cache[id];
  setExtra(s, EXTRA_LEGACY_DATA, Object.keys(cache).length ? cache : undefined);
  ctx.save();
}
