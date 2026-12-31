import { describe, expect, it } from "vitest";
import { KIND_FEATURE, TAB_KINDS } from "../app/workspace/model";
import { findFeature } from "./registry";
import { tabKind, tabKinds } from "./tabKinds";

describe("tab kinds", () => {
  it("has one definition per kind, each backed by a main-area feature", () => {
    expect(tabKinds.map((def) => def.kind).sort()).toEqual([...TAB_KINDS].sort());
    for (const kind of TAB_KINDS) {
      const def = tabKind(kind);
      expect(def.feature).toBe(KIND_FEATURE[kind]);
      expect(findFeature(def.feature)?.area).toBe("main");
    }
  });
});
