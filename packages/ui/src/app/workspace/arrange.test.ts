import { describe, expect, it } from "vitest";
import {
  type Arranged,
  arrange,
  arrangementOf,
  isPinned,
  NO_ARRANGEMENT,
  pin,
  place,
} from "./arrange";

const MAIN: Arranged = { id: "main:r1", main: true };
const A: Arranged = { id: "ws_a", main: false };
const B: Arranged = { id: "ws_b", main: false };
const C: Arranged = { id: "ws_c", main: false };
const DRAFT: Arranged = { id: "draft:1", main: false, draft: { chats: [] } };
const LIST = [MAIN, A, B, C, DRAFT];

const ids = (list: readonly Arranged[]) => list.map((workspace) => workspace.id);

describe("arrange", () => {
  it("lists main first, pinned, until something says otherwise", () => {
    expect(ids(arrange([A, MAIN, B], NO_ARRANGEMENT))).toEqual(["main:r1", "ws_a", "ws_b"]);
    expect(isPinned(MAIN, NO_ARRANGEMENT)).toBe(true);
    expect(isPinned(A, NO_ARRANGEMENT)).toBe(false);
  });

  it("puts the pinned ones first, then the rest, then the drafts", () => {
    const arrangement = { order: ["ws_c", "ws_b"], pins: { ws_c: true } };
    // Main was never placed: it comes before the pinned ones that were.
    expect(ids(arrange(LIST, arrangement))).toEqual(["main:r1", "ws_c", "ws_b", "ws_a", "draft:1"]);
  });

  it("lists a workspace the order does not hold after those it does, as listed", () => {
    expect(ids(arrange([MAIN, A, B, C], { order: ["ws_c"], pins: {} }))).toEqual([
      "main:r1",
      "ws_c",
      "ws_a",
      "ws_b",
    ]);
  });

  it("lets main be unpinned, and never pins a draft", () => {
    const arrangement = { order: [], pins: { "main:r1": false, "draft:1": true } };
    expect(isPinned(MAIN, arrangement)).toBe(false);
    expect(isPinned(DRAFT, arrangement)).toBe(false);
  });
});

describe("place", () => {
  it("moves a workspace before another of its group", () => {
    const next = place(LIST, NO_ARRANGEMENT, "ws_c", "ws_a");
    expect(ids(arrange(LIST, next))).toEqual(["main:r1", "ws_c", "ws_a", "ws_b", "draft:1"]);
    // Drafts are this window's own: not in what is kept.
    expect(next.order).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
  });

  it("moves a workspace last in its group", () => {
    const next = place(LIST, NO_ARRANGEMENT, "ws_a", null);
    expect(ids(arrange(LIST, next))).toEqual(["main:r1", "ws_b", "ws_c", "ws_a", "draft:1"]);
  });

  it("keeps a workspace in its group: above the pinned ones is the start of the rest", () => {
    const next = place(LIST, NO_ARRANGEMENT, "ws_c", "main:r1");
    expect(ids(arrange(LIST, next))).toEqual(["main:r1", "ws_c", "ws_a", "ws_b", "draft:1"]);
    // And a pinned one dropped among the rest stays the last of the pinned.
    const pinned = pin(LIST, NO_ARRANGEMENT, "ws_a", true);
    const moved = place(LIST, pinned, "main:r1", "ws_c");
    expect(ids(arrange(LIST, moved))).toEqual(["ws_a", "main:r1", "ws_b", "ws_c", "draft:1"]);
  });

  it("changes nothing for a draft, an unknown id, or a place before itself", () => {
    expect(place(LIST, NO_ARRANGEMENT, "draft:1", "ws_a")).toBe(NO_ARRANGEMENT);
    expect(place(LIST, NO_ARRANGEMENT, "ws_x", "ws_a")).toBe(NO_ARRANGEMENT);
    expect(place(LIST, NO_ARRANGEMENT, "ws_a", "ws_a")).toBe(NO_ARRANGEMENT);
  });

  it("forgets the workspaces that are gone", () => {
    const next = place(
      [MAIN, A, B],
      { order: ["ws_gone", "ws_b"], pins: { ws_gone: true } },
      "ws_a",
      "ws_b",
    );
    expect(next).toEqual({ order: ["main:r1", "ws_a", "ws_b"], pins: {} });
  });
});

describe("pin", () => {
  it("pins a workspace as the last of the pinned ones", () => {
    const next = pin(LIST, NO_ARRANGEMENT, "ws_c", true);
    expect(next.pins).toEqual({ ws_c: true });
    expect(ids(arrange(LIST, next))).toEqual(["main:r1", "ws_c", "ws_a", "ws_b", "draft:1"]);
  });

  it("unpins a workspace as the first of the rest, main too", () => {
    const next = pin(LIST, NO_ARRANGEMENT, "main:r1", false);
    expect(next.pins).toEqual({ "main:r1": false });
    expect(ids(arrange(LIST, next))).toEqual(["main:r1", "ws_a", "ws_b", "ws_c", "draft:1"]);
    const again = pin(LIST, pin(LIST, next, "ws_b", true), "main:r1", true);
    // Back to what it is anyway: nothing is kept for main.
    expect(again.pins).toEqual({ ws_b: true });
    expect(ids(arrange(LIST, again))).toEqual(["ws_b", "main:r1", "ws_a", "ws_c", "draft:1"]);
  });

  it("changes nothing for a draft or one that is already so", () => {
    expect(pin(LIST, NO_ARRANGEMENT, "draft:1", true)).toBe(NO_ARRANGEMENT);
    expect(pin(LIST, NO_ARRANGEMENT, "main:r1", true)).toBe(NO_ARRANGEMENT);
    expect(pin(LIST, NO_ARRANGEMENT, "ws_a", false)).toBe(NO_ARRANGEMENT);
  });
});

describe("arrangementOf", () => {
  it("reads what was saved and drops the rest", () => {
    expect(arrangementOf(["a", 3, "", "a", "b"], { a: true, b: "yes", c: false })).toEqual({
      order: ["a", "b"],
      pins: { a: true, c: false },
    });
    expect(arrangementOf(undefined, null)).toEqual({ order: [], pins: {} });
  });
});
