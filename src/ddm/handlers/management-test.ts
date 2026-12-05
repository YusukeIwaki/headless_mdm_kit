import type { DeclarationHandler } from "./types.ts";
import { assetStates, getExtra, setExtra, EXTRA_TEST } from "../state.ts";
// com.apple.configuration.management.test (apply: multiple;
// declarative/declarations/configurations/management.test.yaml): Echo is
// "the string to echo back in a status response reason" and ReturnStatus
// (Installed|Failed|Unlocked, default Installed) is "the status the system
// reports back". We therefore surface it as a declaration status reason
// {code: <ReturnStatus>, description: <echo>} in management.declarations
// （推測 — the exact on-wire reason shape was not confirmed against a real
// device; see unresolved). EchoDataAssetReference, when present and the asset
// was fetched, overrides the inline Echo with the asset's UTF-8 contents.
export const handler: DeclarationHandler = (snap, decl) => {
  let echo = typeof decl.Payload.Echo === "string" ? decl.Payload.Echo : "";
  const assetRef = decl.Payload.EchoDataAssetReference as string | undefined;
  if (assetRef) {
    const st = assetStates(snap)[assetRef];
    if (st?.status === "ok" && st.dataB64) echo = Buffer.from(st.dataB64, "base64").toString("utf8");
  }
  const returnStatus = (decl.Payload.ReturnStatus as string | undefined) ?? "Installed";
  const tests = getExtra<Record<string, unknown>>(snap, EXTRA_TEST, {});
  tests[decl.Identifier] = { echo, returnStatus };
  setExtra(snap, EXTRA_TEST, tests);
  const sd = snap.ddm.declarations[decl.Identifier];
  if (sd) sd.reasons.push({ code: returnStatus, description: echo });
};
