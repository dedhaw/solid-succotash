import { beforeEach, describe, expect, it } from "vitest";
import {
  draftKey,
  draftOf,
  dropEdit,
  dropTabDrafts,
  EMPTY_DRAFT,
  editDraft,
  moveDraft,
  queuedMessage,
  resetDrafts,
  saveEdit,
  useDrafts,
} from "./drafts";

const saved = () => JSON.parse(localStorage.getItem("agents.drafts") ?? "null") as unknown;

beforeEach(() => {
  localStorage.clear();
  resetDrafts();
});

describe("a draft", () => {
  it("is one for each tab in each workspace, and is saved", () => {
    const main = draftKey("t1", "/code/app");
    const login = draftKey("t1", "/code/app-login");
    editDraft(main, (draft) => ({ ...draft, text: "Fix the redirect" }));
    editDraft(login, (draft) => ({ ...draft, text: "Add a test" }));

    expect(draftOf(main).text).toBe("Fix the redirect");
    expect(draftOf(login).text).toBe("Add a test");
    expect(draftOf(draftKey("t2", "/code/app"))).toBe(EMPTY_DRAFT);
    expect(saved()).toEqual(useDrafts.getState().drafts);
  });

  it("is dropped once it has no text and no queue, and an empty queue is not paused", () => {
    const key = draftKey("t1", "/code/app");
    const entry = queuedMessage("And the tests");
    editDraft(key, (draft) => ({ ...draft, queue: [entry], held: true }));
    expect(draftOf(key)).toEqual({ text: "", queue: [entry], held: true });

    editDraft(key, (draft) => ({ ...draft, text: "more", queue: [] }));
    expect(draftOf(key)).toEqual({ text: "more", queue: [], held: false });

    editDraft(key, (draft) => ({ ...draft, text: "" }));
    expect(useDrafts.getState().drafts).toEqual({});
    expect(saved()).toBeNull();
  });

  it("gives every queued message an id of its own", () => {
    expect(queuedMessage("a").id).not.toBe(queuedMessage("a").id);
  });

  it("goes with its tab: every workspace's draft of a closed tab is forgotten", () => {
    editDraft(draftKey("t1", "/code/app"), (draft) => ({ ...draft, text: "one" }));
    editDraft(draftKey("t1", "/code/app-login"), (draft) => ({ ...draft, text: "two" }));
    editDraft(draftKey("t2", "/code/app"), (draft) => ({ ...draft, text: "three" }));

    dropTabDrafts("t1");
    expect(Object.keys(useDrafts.getState().drafts)).toEqual([draftKey("t2", "/code/app")]);
    expect(saved()).toEqual(useDrafts.getState().drafts);
  });

  it("goes with a tab that follows its agent into another workspace, unless one is there", () => {
    const main = draftKey("t1", "/code/app");
    const cart = draftKey("t1", "/code/app-cart");
    editDraft(main, (draft) => ({ ...draft, text: "and the totals" }));
    editDraft(draftKey("t2", "/code/app"), (draft) => ({ ...draft, text: "another tab's" }));

    moveDraft("t1", "/code/app", "/code/app-cart");
    expect(draftOf(cart).text).toBe("and the totals");
    expect(draftOf(main)).toBe(EMPTY_DRAFT);
    expect(draftOf(draftKey("t2", "/code/app")).text).toBe("another tab's");
    expect(saved()).toEqual(useDrafts.getState().drafts);

    // Nothing to take, or something already written there: both stay as they are.
    moveDraft("t1", "/code/app", "/code/app-cart");
    editDraft(main, (draft) => ({ ...draft, text: "for main" }));
    moveDraft("t1", "/code/app", "/code/app-cart");
    expect(draftOf(cart).text).toBe("and the totals");
    expect(draftOf(main).text).toBe("for main");
  });
});

describe("changing a queued message", () => {
  const key = draftKey("t1", "w1");
  const one = { id: 1, text: "One" };
  const two = { id: 2, text: "Two" };
  const editingTwo = {
    text: "Two more",
    queue: [one, two],
    held: false,
    editing: { id: 2, typed: "half" },
  };

  it("saves the change in place, and gives the text bar back what was typed", () => {
    expect(saveEdit(editingTwo)).toEqual({
      text: "half",
      queue: [one, { id: 2, text: "Two more" }],
      held: false,
      editing: null,
    });
  });

  it("takes an emptied message out of the queue", () => {
    expect(saveEdit({ ...editingTwo, text: "  " }).queue).toEqual([one]);
  });

  it("drops the change", () => {
    expect(dropEdit(editingTwo)).toMatchObject({ text: "half", queue: [one, two], editing: null });
  });

  it("forgets a change whose message left the queue, and keeps no empty editing", () => {
    editDraft(key, () => editingTwo);
    editDraft(key, (draft) => ({ ...draft, queue: [one] }));
    expect(draftOf(key)).toEqual({ text: "half", queue: [one], held: false });
    editDraft(key, (draft) => saveEdit({ ...draft, editing: { id: 1, typed: "" } }));
    expect("editing" in draftOf(key)).toBe(false);
  });
});
