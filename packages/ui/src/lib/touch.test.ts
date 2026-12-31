import { afterEach, expect, it, vi } from "vitest";
import { focusForTyping, TOUCH_QUERY } from "./touch";

afterEach(() => vi.unstubAllGlobals());

const touch = (yes: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: yes && query === TOUCH_QUERY }));

it("puts the cursor in the field where there is a keyboard to type on", () => {
  touch(false);
  const focus = vi.fn();
  focusForTyping({ focus });
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
});

it("does not bring up the on-screen keyboard unasked", () => {
  touch(true);
  const focus = vi.fn();
  focusForTyping({ focus });
  expect(focus).not.toHaveBeenCalled();
});
