import { describe, expect, it } from "vitest";
import { features, featuresIn, findFeature } from "./registry";

describe("feature registry", () => {
  it("has unique, URL-safe ids", () => {
    const ids = features.map((feature) => feature.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
  });

  it("orders each area and finds features by id", () => {
    const orders = featuresIn("main").map((feature) => feature.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(findFeature("terminal")?.area).toBe("main");
    expect(findFeature("nope")).toBeUndefined();
  });
});
