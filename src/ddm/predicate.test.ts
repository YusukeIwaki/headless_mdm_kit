// PredicateEngine tests (BEHAVIOR B-DDM-07). Resolver mirrors status items.
import { expect, test } from "bun:test";
import { evaluatePredicate } from "./predicate.ts";

const values: Record<string, unknown> = {
  "device.model.family": "iPhone",
  "device.operating-system.version": "18.2",
  "passcode.is-present": true,
  "device.power.battery-health": 87,
};
const resolve = (n: string) => values[n];
const ev = (src: string) => evaluatePredicate(src, resolve);
// Narrowing helper so assertions can use .value without casts everywhere.
function val(src: string): boolean {
  const r = ev(src);
  if (!r.ok) throw new Error(`predicate did not evaluate: ${src} -> ${r.error} ${r.detail ?? ""}`);
  return r.value;
}

test("B-DDM-07 example predicate from activation spec (AppleTV example)", () => {
  expect(ev("@status(device.model.family) == 'AppleTV'")).toEqual({ ok: true, value: false });
  expect(ev("@status(device.model.family) == 'iPhone'")).toEqual({ ok: true, value: true });
  expect(ev('@status(device.model.family) == "iPhone"')).toEqual({ ok: true, value: true });
});

test("B-DDM-07 logical operators, precedence, parentheses, NOT", () => {
  expect(val("@status(device.model.family) == 'iPhone' AND @status(passcode.is-present) == true")).toBe(true);
  expect(val("@status(device.model.family) == 'iPad' OR @status(passcode.is-present) == TRUE")).toBe(true);
  expect(val("NOT (@status(passcode.is-present) == false)")).toBe(true);
  // AND binds tighter than OR: false OR (true AND false) = false
  expect(val("@status(device.model.family) == 'iPad' OR @status(passcode.is-present) == true AND @status(device.model.family) == 'iPad'")).toBe(false);
  expect(val("@status(device.model.family) == 'iPhone' && !(@status(passcode.is-present) == false)")).toBe(true);
  expect(val("TRUEPREDICATE")).toBe(true);
  expect(val("FALSEPREDICATE OR @status(passcode.is-present) == true")).toBe(true);
});

test("B-DDM-07 version strings compare numerically, numbers compare as numbers", () => {
  expect(val("@status(device.operating-system.version) >= '17.0'")).toBe(true);
  expect(val("@status(device.operating-system.version) > '18.10'")).toBe(false);
  expect(val("@status(device.operating-system.version) == '18.2.0'")).toBe(true);
  expect(val("@status(device.power.battery-health) > 80")).toBe(true);
  expect(val("@status(device.power.battery-health) <= 87")).toBe(true);
  expect(val("@status(device.power.battery-health) != 87")).toBe(false);
});

test("B-DDM-07 IN and string operators", () => {
  expect(val("@status(device.model.family) IN {'iPad', 'iPhone', 'AppleTV'}")).toBe(true);
  expect(val("@status(device.model.family) IN ('iPad', 'AppleTV')")).toBe(false);
  expect(val("@status(device.model.family) BEGINSWITH[c] 'iphone'")).toBe(true);
  expect(val("@status(device.model.family) CONTAINS 'Pho'")).toBe(true);
  expect(val("@status(device.model.family) ENDSWITH 'TV'")).toBe(false);
});

test("B-DDM-07 parse errors are distinct from eval errors and false", () => {
  expect(ev("@status(device.model.family) === 'iPhone'")).toMatchObject({ ok: false, error: "parse" });
  expect(ev("@status(device.model.family) == 'iPhone")).toMatchObject({ ok: false, error: "parse" });
  expect(ev("")).toMatchObject({ ok: false, error: "parse" });
  expect(ev("@status(nosuch.item) == 1")).toMatchObject({ ok: false, error: "eval" });
  expect(ev("@status(device.model.family) MATCHES 'i.*'")).toMatchObject({ ok: false, error: "custom-operator" });
  // Whole string must parse even under a short-circuitable FALSEPREDICATE.
  expect(ev("FALSEPREDICATE AND @status(device.model.family) ==")).toMatchObject({ ok: false, error: "parse" });
  // Type-mismatched ordering is an eval error, not a silent false.
  expect(ev("@status(device.model.family) > 3")).toMatchObject({ ok: false, error: "eval" });
});
