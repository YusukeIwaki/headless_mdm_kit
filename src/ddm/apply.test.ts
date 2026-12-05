// ApplyEngine tests (BEHAVIOR B-DDM-08): schema combinetypes.
import { expect, test } from "bun:test";
import { combineValues, mergeCombined } from "./apply.ts";

test("B-DDM-08 passcode.settings merges number-max / number-min / boolean-or", () => {
  const merged = mergeCombined("com.apple.configuration.passcode.settings", [
    { MinimumLength: 4, MaximumFailedAttempts: 10, RequireComplexPasscode: false },
    { MinimumLength: 8, MaximumFailedAttempts: 6, RequireComplexPasscode: true, MaximumPasscodeAgeInDays: 90 },
    { MaximumPasscodeAgeInDays: 30 },
  ]);
  expect(merged).toEqual({
    MinimumLength: 8, // number-max
    MaximumFailedAttempts: 6, // number-min
    RequireComplexPasscode: true, // boolean-or
    MaximumPasscodeAgeInDays: 30, // number-min
  });
});

test("B-DDM-08 boolean-and and enum-last (softwareupdate.settings)", () => {
  const merged = mergeCombined("com.apple.configuration.softwareupdate.settings", [
    { Notifications: true, RecommendedCadence: "All" },
    { Notifications: false, RecommendedCadence: "Newest" },
  ]);
  expect(merged).toEqual({ Notifications: false, RecommendedCadence: "Newest" });
});

test("B-DDM-08 set-union dedupes status-subscription items", () => {
  const merged = mergeCombined("com.apple.configuration.management.status-subscriptions", [
    { StatusItems: [{ Name: "passcode.is-present" }, { Name: "app.managed.list" }] },
    { StatusItems: [{ Name: "app.managed.list" }, { Name: "device.operating-system.version" }] },
  ]);
  expect((merged.StatusItems as Array<{ Name: string }>).map((i) => i.Name))
    .toEqual(["passcode.is-present", "app.managed.list", "device.operating-system.version"]);
});

test("B-DDM-08 set-intersection / array-append / enum-first primitives", () => {
  expect(combineValues("set-intersection", [["a", "b", "c"], ["b", "c", "d"]])).toEqual(["b", "c"]);
  expect(combineValues("array-append", [[1, 2], [3]])).toEqual([1, 2, 3]);
  expect(combineValues("enum-first", ["x", "y"])).toBe("x");
  expect(combineValues("boolean-and", [true, true])).toBe(true);
  expect(combineValues(undefined, ["only"])).toBe("only");
  expect(combineValues("number-max", [])).toBeUndefined();
});
