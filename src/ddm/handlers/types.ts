import type { DeviceSnapshot } from "../../contracts/device.ts";
import type { Declaration } from "../../contracts/ddm.ts";
/**
 * Apply one active+valid declaration to device state. One file per Type (ARCH §12).
 *
 * Engine contract (src/ddm/index.ts reevaluate):
 * - DDM-derived state is reset before handlers run, and handlers run in
 *   Identifier order, so a handler must (re)derive its full effect from the
 *   declaration(s) on every call and stay idempotent.
 * - `effective[Identifier]` is set by the engine before the call (the merged
 *   payload for apply:combined Types, the declaration's own payload otherwise);
 *   handlers do not set it.
 * - For apply:combined Types `merged` is the ApplyEngine result across all
 *   active declarations of the Type; the handler is still called once per
 *   declaration with the same `merged`, so merged-driven effects must be
 *   assignment-shaped, not accumulative.
 * - A handler that cannot apply may append to
 *   snap.ddm.declarations[decl.Identifier].reasons and set its `active` false.
 */
export type DeclarationHandler = (
  snap: DeviceSnapshot,
  decl: Declaration,
  merged?: Record<string, unknown>,
) => void;
