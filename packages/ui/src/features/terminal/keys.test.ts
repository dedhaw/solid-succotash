import { expect, it } from "vitest";
import { keyBytes, withCtrl } from "./keys";

const typed = (text: string) => new TextEncoder().encode(text);

it("sends the arrow keys in the form the program asked for", () => {
  expect(keyBytes("up", false, false)).toBe("\x1b[A");
  expect(keyBytes("up", false, true)).toBe("\x1bOA");
  // With Ctrl there is one form only.
  expect(keyBytes("left", true, true)).toBe("\x1b[1;5D");
  expect(keyBytes("escape", false, true)).toBe("\x1b");
  expect(keyBytes("tab", false, false)).toBe("\t");
});

it.each([
  ["c", 0x03],
  ["C", 0x03],
  ["[", 0x1b],
  [" ", 0x00],
])("makes Ctrl+%s of what is typed", (key, code) => {
  expect(withCtrl(typed(key))).toEqual(Uint8Array.of(code));
});

it("leaves what has no Ctrl form as it was typed", () => {
  for (const text of ["1", "é", "hello", "\r"]) {
    expect(withCtrl(typed(text))).toEqual(typed(text));
  }
});
