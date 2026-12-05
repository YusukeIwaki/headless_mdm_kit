// ApplyEngine (ARCH §8, BEHAVIOR B-DDM-08): effective-configuration computation.
// Declaration schemas declare an `apply` kind and per-key `combinetype`
// (apple/device-management declarative/declarations/configurations/*.yaml):
//   combined - all active declarations of the Type merge into ONE effective payload
//   multiple - each active declaration applies independently
//   single   - at most one declaration of the Type can be in effect
// Combinetypes implemented here are the values used by the schemas
// (passcode.settings, softwareupdate.settings, management.status-subscriptions, ...).
// Keys with no combinetype in a `combined` type: the schemas are silent; we take
// the last declaration's value (stable order = Identifier sort) — marked 推測.
import { DECLARATION_TYPES } from "./catalog.ts";

function clone<T>(v: T): T { return v === undefined ? v : structuredClone(v); }

function valuesFor(key: string, payloads: Array<Record<string, unknown>>): unknown[] {
  return payloads.filter((p) => p[key] !== undefined).map((p) => p[key]);
}

function asArray(v: unknown): unknown[] { return Array.isArray(v) ? v : [v]; }
function keyOf(v: unknown): string { return JSON.stringify(v) ?? String(v); }
function dedupe(items: unknown[]): unknown[] {
  const seen = new Set<string>(); const out: unknown[] = [];
  for (const x of items) { const k = keyOf(x); if (!seen.has(k)) { seen.add(k); out.push(x); } }
  return out;
}

/** Combine the values of one payload key across `combined` declarations. */
export function combineValues(combinetype: string | undefined, values: unknown[]): unknown {
  if (values.length === 0) return undefined;
  switch (combinetype) {
    case "boolean-or": return values.some((v) => v === true);
    case "boolean-and": return values.every((v) => v === true);
    case "number-max": return Math.max(...values.map((v) => Number(v)));
    case "number-min": return Math.min(...values.map((v) => Number(v)));
    case "enum-first":
    case "first": return clone(values[0]);
    case "enum-last":
    case "last": return clone(values[values.length - 1]);
    case "set-union": return dedupe(values.flatMap(asArray)).map(clone);
    case "set-intersection": {
      const [first, ...rest] = values.map((v) => dedupe(asArray(v)));
      return first.filter((x) => rest.every((arr) => arr.some((y) => keyOf(y) === keyOf(x)))).map(clone);
    }
    case "array-append": return values.flatMap(asArray).map(clone);
    case "dictionary": // shallow-merge dictionaries, later keys win (推測 for combine-less dict keys)
    default: {
      const last = values[values.length - 1];
      if (values.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
        return Object.assign({}, ...values.map((v) => clone(v)));
      }
      return clone(last);
    }
  }
}

/**
 * Merge all payloads of one `combined` declaration Type into the effective
 * payload, using the schema's per-key combinetype table. Declarations are
 * merged in the order given (callers pass Identifier-sorted order so
 * enum-first/enum-last are deterministic — the schemas do not define the
 * declaration order, 推測).
 */
export function mergeCombined(type: string, payloads: Array<Record<string, unknown>>): Record<string, unknown> {
  const spec = DECLARATION_TYPES[type];
  const keys = new Set<string>();
  for (const p of payloads) for (const k of Object.keys(p)) keys.add(k);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const v = combineValues(spec?.keys[key]?.combine, valuesFor(key, payloads));
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export function applyKindOf(type: string): "combined" | "multiple" | "single" {
  return DECLARATION_TYPES[type]?.apply ?? "multiple";
}
