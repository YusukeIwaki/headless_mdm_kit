import type { DeclarationHandler } from "./types.ts";
// com.apple.configuration.passcode.settings (apply: combined;
// declarative/declarations/configurations/passcode.settings.yaml).
// Derives passcode.is-compliant from the *merged* effective policy.
// Simulated passcode model (推測, the simulator has no real passcode): a present
// passcode is a 6-digit numeric code — length 6, not complex, not alphanumeric,
// zero complex characters. Console set-passcode only flips presence.
const SIM_PASSCODE_LENGTH = 6;

export const handler: DeclarationHandler = (snap, decl, merged) => {
  const policy = merged ?? decl.Payload;
  // "The presence of any other keys implicitly requires a passcode" (RequirePasscode key).
  const implicitlyRequired = Object.keys(policy).length > 0;
  const required = policy.RequirePasscode === true || implicitlyRequired;
  if (!snap.passcodePresent) {
    snap.passcodeCompliant = !required;
    return;
  }
  let compliant = true;
  const num = (k: string, dflt: number) => (typeof policy[k] === "number" ? (policy[k] as number) : dflt);
  if (SIM_PASSCODE_LENGTH < num("MinimumLength", 0)) compliant = false;
  if (policy.RequireComplexPasscode === true) compliant = false; // numeric code is "simple"
  if (policy.RequireAlphanumericPasscode === true) compliant = false; // no letters
  if (num("MinimumComplexCharacters", 0) > 0) compliant = false; // no complex chars
  // MaximumFailedAttempts / grace / age keys constrain behaviour over time, not
  // the static compliance of the (simulated) current passcode.
  snap.passcodeCompliant = compliant;
};
