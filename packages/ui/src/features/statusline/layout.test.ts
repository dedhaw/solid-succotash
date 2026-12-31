import { describe, expect, it, vi } from "vitest";
import {
  applyOrder,
  circleCount,
  DEFAULT_PREFS,
  fitCount,
  loadPrefs,
  moveInOrder,
  PREFS_EVENT,
  STORAGE_KEY,
  savePrefs,
  shortLabel,
  shownCount,
  stackLabels,
  stackWidth,
} from "./layout";

describe("the stack of circles", () => {
  it("names up to two hidden pills, then two and a count", () => {
    expect(circleCount(0)).toBe(0);
    expect(circleCount(1)).toBe(1);
    expect(circleCount(2)).toBe(2);
    expect(circleCount(3)).toBe(3);
    expect(circleCount(9)).toBe(3);
    expect(stackLabels(["git"])).toEqual({ named: ["git"], more: 0 });
    expect(stackLabels(["git", "ci"])).toEqual({ named: ["git", "ci"], more: 0 });
    // The mock: "git", "ci", "+1".
    expect(stackLabels(["git", "ci", "node"])).toEqual({ named: ["git", "ci"], more: 1 });
    expect(stackLabels(["a", "b", "c", "d", "e"])).toEqual({ named: ["a", "b"], more: 3 });
  });

  it("is a 4px margin and 24px circles that overlap by 4", () => {
    expect(stackWidth(0)).toBe(0);
    expect(stackWidth(1)).toBe(28);
    expect(stackWidth(2)).toBe(48);
    expect(stackWidth(3)).toBe(68);
    expect(stackWidth(12)).toBe(68);
  });
});

describe("fitCount", () => {
  it("is zero without pills and everything when it all fits", () => {
    expect(fitCount([], 500)).toBe(0);
    // 60 + 6 + 200 + 6 + 130
    expect(fitCount([60, 200, 130], 402)).toBe(3);
  });

  it("leaves room for the circles that stand for the rest", () => {
    const widths = [60, 200, 130];
    // One pixel short of all three: two pills, a gap and one circle is 60+6+200+6+28 = 300.
    expect(fitCount(widths, 401)).toBe(2);
    expect(fitCount(widths, 300)).toBe(2);
    // Too narrow for that: one pill and two circles is 60+6+48 = 114.
    expect(fitCount(widths, 299)).toBe(1);
  });

  it("draws the mock: three pills and three circles of six", () => {
    const widths = [58, 268, 170, 52, 46, 80];
    const three = 58 + 268 + 170 + 6 * 2 + 6 + 68;
    expect(fitCount(widths, three)).toBe(3);
    expect(fitCount(widths, three - 1)).toBe(2);
    // The fourth also needs its gap; the stack then has two circles, not three.
    expect(fitCount(widths, 58 + 268 + 170 + 52 + 6 * 3 + 6 + 48)).toBe(4);
  });

  it("never goes below one pill, and forgives half a pixel", () => {
    expect(fitCount([300, 300], 10)).toBe(1);
    expect(fitCount([300], 10)).toBe(1);
    expect(fitCount([100.2, 100.2], 206)).toBe(2);
  });
});

describe("shownCount", () => {
  it("is the smaller of the user's limit and what fits, and at least one", () => {
    expect(shownCount(0, null, 0)).toBe(0);
    expect(shownCount(6, null, 6)).toBe(6);
    expect(shownCount(6, null, 3)).toBe(3);
    expect(shownCount(6, 2, 5)).toBe(2);
    expect(shownCount(6, 9, 4)).toBe(4);
    expect(shownCount(6, 0, 4)).toBe(1);
    expect(shownCount(3, 2, 0)).toBe(1);
  });
});

describe("shortLabel", () => {
  it("is the first word without its leading symbols, three characters at most", () => {
    expect(shortLabel({ text: "● ox" })).toBe("ox");
    expect(shortLabel({ text: "Fable 5.2 │ ━━━━────── 42% │ $3.20" })).toBe("Fab");
    expect(shortLabel({ text: "Usage ━━──────── 18%" })).toBe("Usa");
    expect(shortLabel({ text: "⎇ git main" })).toBe("git");
    expect(shortLabel({ text: "$3.20" })).toBe("3.2");
    expect(shortLabel({ text: "━━━" })).toBe("·");
    expect(shortLabel({ text: "━━━" }, "status item")).toBe("status item");
  });
});

describe("the remembered order", () => {
  it("is printed order until the user moves something", () => {
    expect(applyOrder(3, [])).toEqual([0, 1, 2]);
    expect(applyOrder(0, [2, 1])).toEqual([]);
  });

  it("goes by line number, so it survives the text changing and lines coming and going", () => {
    expect(applyOrder(3, [2, 0, 1])).toEqual([2, 0, 1]);
    // A line fewer: the missing one is skipped.
    expect(applyOrder(2, [2, 0, 1])).toEqual([0, 1]);
    // Lines the order never saw follow in printed order.
    expect(applyOrder(5, [2, 0, 1])).toEqual([2, 0, 1, 3, 4]);
    // Rubbish is ignored.
    expect(applyOrder(3, [1, 1, -4, 1.5, 99])).toEqual([1, 0, 2]);
  });

  it("moves a pill between display positions", () => {
    expect(moveInOrder(3, [], 0, 2)).toEqual([1, 2, 0]);
    expect(moveInOrder(3, [1, 2, 0], 2, 0)).toEqual([0, 1, 2]);
    expect(moveInOrder(4, [3, 0], 1, 0)).toEqual([0, 3, 1, 2]);
  });

  it("ignores a move that goes nowhere", () => {
    expect(moveInOrder(3, [2, 0, 1], 1, 1)).toEqual([2, 0, 1]);
    expect(moveInOrder(3, [2, 0, 1], 0, 3)).toEqual([2, 0, 1]);
    expect(moveInOrder(3, [2, 0, 1], -1, 0)).toEqual([2, 0, 1]);
  });

  it("keeps remembering lines that are not printed right now", () => {
    // Five lines were ordered; only two are printed at the moment.
    const next = moveInOrder(2, [4, 1, 3, 0, 2], 0, 1);
    expect(next).toEqual([0, 1, 4, 3, 2]);
    // When the others come back they keep their order among themselves.
    expect(applyOrder(5, next)).toEqual([0, 1, 4, 3, 2]);
  });
});

describe("loadPrefs and savePrefs", () => {
  it("round-trips through localStorage", () => {
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    savePrefs({ order: [2, 0, 1], shown: 2 });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")).toEqual({
      order: [2, 0, 1],
      shown: 2,
    });
    expect(loadPrefs()).toEqual({ order: [2, 0, 1], shown: 2 });
  });

  it("falls back to the defaults for anything it cannot use", () => {
    for (const stored of ["not json", "null", "7", '"x"']) {
      localStorage.setItem(STORAGE_KEY, stored);
      expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ order: [1, "a", -1, 0.5, 0], shown: 0 }));
    expect(loadPrefs()).toEqual({ order: [1, 0], shown: null });
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ order: "210", shown: "2" }));
    expect(loadPrefs()).toEqual({ order: [], shown: null });
  });

  it("does without storage where the browser refuses it", () => {
    const refused = vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      expect(loadPrefs()).toEqual(DEFAULT_PREFS);
      expect(() => savePrefs({ order: [1, 0], shown: 1 })).not.toThrow();
    } finally {
      refused.mockRestore();
    }
  });

  it("still tells the other lines of pills when the disk is full", async () => {
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const heard: unknown[] = [];
    const listen = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener(PREFS_EVENT, listen);
    savePrefs({ order: [1, 0], shown: null });
    await Promise.resolve();
    window.removeEventListener(PREFS_EVENT, listen);
    full.mockRestore();
    expect(heard).toEqual([{ order: [1, 0], shown: null }]);
  });
});
