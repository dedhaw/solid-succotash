import { describe, expect, it } from "vitest";
import { branchDrop, insertionAt, type Slot, sameDrop, workspaceDrop } from "./dropGeometry";

/** Rows 40px tall, one under the other. */
const rows = (...ids: string[]): Slot[] =>
  ids.map((id, index) => ({ id, top: index * 40, bottom: index * 40 + 40 }));

describe("insertionAt", () => {
  it("is before the first row whose middle is below the pointer", () => {
    const list = rows("a", "b", "c");
    expect(insertionAt(5, list)).toEqual({ kind: "before", id: "a", y: 0 });
    expect(insertionAt(30, list)).toEqual({ kind: "before", id: "b", y: 40 });
    expect(insertionAt(59, list)).toEqual({ kind: "before", id: "b", y: 40 });
    expect(insertionAt(110, list)).toEqual({ kind: "before", id: null, y: 120 });
    expect(insertionAt(10, [])).toBeNull();
  });
});

describe("workspaceDrop", () => {
  const list = rows("a", "b", "c");

  it("says where a workspace would stand among its peers", () => {
    expect(workspaceDrop(5, list, "c")).toEqual({ kind: "before", id: "a", y: 0 });
    expect(workspaceDrop(115, list, "a")).toEqual({ kind: "before", id: null, y: 120 });
  });

  it("is nothing where the workspace stands already", () => {
    // Over its own row, and just under the row before it.
    expect(workspaceDrop(50, list, "b")).toBeNull();
    expect(workspaceDrop(70, list, "b")).toBeNull();
    expect(workspaceDrop(30, list, "b")).toBeNull();
    expect(workspaceDrop(115, list, "c")).toBeNull();
  });
});

describe("branchDrop", () => {
  const list = rows("main", "own", "other", "full");
  const accepts = (id: string) => id === "other";

  it("drops into the workspace under the pointer when it takes branches", () => {
    expect(branchDrop(100, list, "own", accepts)).toEqual({ kind: "into", id: "other" });
  });

  it("is nothing over its own workspace, or one that takes none", () => {
    expect(branchDrop(60, list, "own", accepts)).toBeNull();
    expect(branchDrop(20, list, "own", accepts)).toBeNull();
    expect(branchDrop(140, list, "own", accepts)).toBeNull();
  });

  it("drops between rows near a row's edge: a workspace of its own there", () => {
    expect(branchDrop(83, list, "own", accepts)).toEqual({ kind: "before", id: "other", y: 80 });
    expect(branchDrop(117, list, "own", accepts)).toEqual({ kind: "before", id: "full", y: 120 });
    expect(branchDrop(157, list, "own", accepts)).toEqual({ kind: "before", id: null, y: 160 });
    // Under the last row too.
    expect(branchDrop(170, list, "own", accepts)).toEqual({ kind: "before", id: null, y: 160 });
  });
});

describe("sameDrop", () => {
  it("compares two answers", () => {
    expect(sameDrop(null, null)).toBe(true);
    expect(sameDrop({ kind: "into", id: "a" }, { kind: "into", id: "a" })).toBe(true);
    expect(sameDrop({ kind: "into", id: "a" }, { kind: "before", id: "a", y: 0 })).toBe(false);
    expect(sameDrop({ kind: "before", id: "a", y: 0 }, { kind: "before", id: "a", y: 4 })).toBe(
      false,
    );
    expect(sameDrop({ kind: "into", id: "a" }, null)).toBe(false);
  });
});
