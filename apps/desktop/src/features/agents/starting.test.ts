import { afterEach, describe, expect, it } from "vitest";
import { beginStart, startingElsewhere, useStarting } from "./starting";

const agent = (id: string, more: { provider?: string; worktree?: string } = {}) => ({
  id,
  provider: "claude",
  worktree: "/code/app",
  ...more,
});
const place = { provider: "claude", worktree: "/code/app/" };
const held = (tabId: string, list: ReturnType<typeof agent>[]) =>
  startingElsewhere(tabId, useStarting.getState().starts, list);

afterEach(() => useStarting.setState({ starts: [] }));

describe("an agent a tab is starting", () => {
  it("is held back from the other tabs until the start is settled", () => {
    const settled = beginStart("a", place, [agent("old")]);
    const list = [agent("old"), agent("new")];
    expect(held("b", list)).toEqual(["new"]);
    expect(held("a", list)).toEqual([]);
    settled();
    expect(held("b", list)).toEqual([]);
  });

  it("is one of that harness in that worktree, and no other", () => {
    beginStart("a", place, []);
    expect(
      held("b", [agent("x", { provider: "codex" }), agent("y", { worktree: "/code/other" })]),
    ).toEqual([]);
  });

  it("keeps two starts apart: each settles its own", () => {
    const first = beginStart("a", place, []);
    const second = beginStart("b", place, []);
    first();
    // Settled twice changes nothing.
    first();
    expect(held("a", [agent("new")])).toEqual(["new"]);
    expect(held("b", [agent("new")])).toEqual([]);
    second();
    expect(useStarting.getState().starts).toEqual([]);
  });
});
