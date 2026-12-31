import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The drafts are read when the module loads: each test loads it anew, as a
// reload of the window does, with what storage holds by then.
const KEY = "agents.drafts";
const reload = async () => {
  vi.resetModules();
  return import("./drafts");
};
const draft = (text: string, queue: { id: number; text: string }[] = [], held = false) => ({
  text,
  queue,
  held,
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("../../app/store");
});

describe("drafts over a reload", () => {
  it("brings back the text, the queue and its pause", async () => {
    const before = await reload();
    const key = before.draftKey("t1", "/code/app");
    const entry = before.queuedMessage("And the tests");
    before.editDraft(key, () => draft("Fix it", [entry], true));

    const after = await reload();
    expect(after.draftOf(key)).toEqual(draft("Fix it", [entry], true));
    // A new message does not take the number of one that still waits.
    expect(after.queuedMessage("More").id).toBeGreaterThan(entry.id);
  });

  it("brings back the pictures, and not a draft whose pictures are damaged", async () => {
    const image = { path: "/data/drops/1/a.png", name: "a.png", width: 4, height: 3 };
    const before = await reload();
    const key = before.draftKey("t1", "/code/app");
    const entry = before.queuedMessage("", [image]);
    // Pictures alone are a draft too.
    before.editDraft(key, (now) => ({ ...now, images: [image], queue: [entry] }));
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    localStorage.setItem(
      KEY,
      JSON.stringify({ ...saved, "t2\n/a": { ...draft("x"), images: [{ path: 1 }] } }),
    );

    const after = await reload();
    expect(after.useDrafts.getState().drafts).toEqual({
      [key]: { ...draft("", [entry]), images: [image] },
    });
    after.editDraft(key, (now) => ({ ...now, images: [], queue: [] }));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("keeps the good drafts when others in storage are damaged", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        "t1\n/a": draft("good"),
        "t2\n/a": null,
        "t3\n/a": "text",
        "t4\n/a": { text: 1, queue: [], held: false },
        "t5\n/a": { text: "x", queue: "none", held: false },
        "t6\n/a": { text: "x", queue: [], held: "no" },
        "t7\n/a": { text: "x", queue: [null], held: false },
        "t8\n/a": { text: "x", queue: [{ id: "1", text: "x" }], held: false },
        "t9\n/a": { text: "x", queue: [{ id: 1 }], held: false },
      }),
    );
    const { useDrafts } = await reload();
    expect(useDrafts.getState().drafts).toEqual({ "t1\n/a": draft("good") });
  });

  it.each(["{not json", '"text"', "7", "null"])(
    "starts empty when storage holds %s",
    async (raw) => {
      localStorage.setItem(KEY, raw);
      const { useDrafts } = await reload();
      expect(useDrafts.getState().drafts).toEqual({});
    },
  );

  it("does not bring back the draft of a workspace that had no worktree yet", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ "t1\ndraft:1": draft("gone"), "t1\n/a": draft("here") }),
    );
    const { useDrafts } = await reload();
    expect(Object.keys(useDrafts.getState().drafts)).toEqual(["t1\n/a"]);
  });
});

describe("when storage cannot be used", () => {
  it("keeps the drafts for this window", async () => {
    const refuse = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.stubGlobal("localStorage", {
      getItem: refuse,
      setItem: refuse,
      removeItem: refuse,
      clear: () => {},
    });
    const { draftKey, draftOf, editDraft } = await reload();
    const key = draftKey("t1", "/a");
    editDraft(key, (now) => ({ ...now, text: "still here" }));
    expect(draftOf(key).text).toBe("still here");
    editDraft(key, (now) => ({ ...now, text: "" }));
    expect(draftOf(key).text).toBe("");
  });
});

describe("another workspace window", () => {
  it("neither takes the first window's drafts nor writes over them", async () => {
    const saved = JSON.stringify({ "t1\n/a": draft("the first window's") });
    localStorage.setItem(KEY, saved);
    vi.doMock("../../app/store", async (original) => ({
      ...(await original<typeof import("../../app/store")>()),
      windowRole: () => "extra",
    }));
    const { draftKey, draftOf, editDraft, useDrafts } = await reload();
    expect(useDrafts.getState().drafts).toEqual({});
    const key = draftKey("t1", "/a");
    editDraft(key, (now) => ({ ...now, text: "mine" }));
    expect(draftOf(key).text).toBe("mine");
    expect(localStorage.getItem(KEY)).toBe(saved);
  });
});
