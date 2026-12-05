import type { DeclarationHandler } from "./types.ts";
import { setExtra } from "../state.ts";
// com.apple.configuration.softwareupdate.settings (apply: combined;
// declarative/declarations/configurations/softwareupdate.settings.yaml).
// The merged settings are recorded (and are the effective payload via the
// engine); the simulator does not model deferral countdowns or notification
// suppression beyond storing them （推測 scope — enforcement timing lives in
// softwareupdate-enforcement.ts).
export const handler: DeclarationHandler = (snap, decl, merged) => {
  setExtra(snap, "ddm.softwareUpdateSettings", merged ?? decl.Payload);
};
