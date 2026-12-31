import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "editor.untitled";

/** The module as a window that has just opened loads it. */
async function newWindow() {
  vi.resetModules();
  return await import("./untitled");
}

beforeEach(() => localStorage.clear());

describe("untitled texts in storage", () => {
  it("come back in a new window", async () => {
    localStorage.setItem(KEY, JSON.stringify({ t1: "a thought", t2: "another" }));
    const { untitledText } = await newWindow();
    expect(untitledText("t1")).toBe("a thought");
    expect(untitledText("t2")).toBe("another");
    expect(untitledText("t3")).toBe("");
  });

  it.each([
    ["is not JSON", "{oops"],
    ["is not a set of texts", "null"],
    ["holds things that are not text", '{"t1": 7, "t2": "", "t3": null}'],
  ])("are ignored when what is stored %s", async (_what, stored) => {
    localStorage.setItem(KEY, stored);
    const { useUntitled } = await newWindow();
    expect(useUntitled.getState().texts).toEqual({});
  });

  it("are written before the window goes away, without waiting for a pause in typing", async () => {
    const { editUntitled } = await newWindow();
    editUntitled("t1", "half a thought");
    expect(localStorage.getItem(KEY)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(localStorage.getItem(KEY) ?? "")).toEqual({ t1: "half a thought" });
  });

  it("keep the newest 20, and leave out one too large to store", async () => {
    const { editUntitled, flushUntitled, untitledText } = await newWindow();
    for (let n = 1; n <= 21; n += 1) editUntitled(`t${n}`, `text ${n}`);
    // Edited last, so it is no longer the oldest.
    editUntitled("t1", "text 1, again");
    editUntitled("big", "x".repeat(1_000_001));
    flushUntitled();
    const stored = Object.keys(JSON.parse(localStorage.getItem(KEY) ?? ""));
    expect(stored).toHaveLength(20);
    expect(stored).toContain("t1");
    expect(stored).not.toContain("t2");
    expect(stored).not.toContain("big");
    // It is only not kept for a reload.
    expect(untitledText("big")).toHaveLength(1_000_001);
  });
});
