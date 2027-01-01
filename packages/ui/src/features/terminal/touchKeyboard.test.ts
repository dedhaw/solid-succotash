import { expect, it } from "vitest";
import { editKeys, PAD } from "./touchKeyboard";

const keys = (before: string, after: string, inputType = "insertText") =>
  editKeys(PAD + before, after, inputType);

it("sends a word the keyboard put in", () => {
  expect(keys("", `${PAD}status `)).toBe("status ");
  expect(keys("git ", `${PAD}git 👍`)).toBe("👍");
});

it("takes back what a correction replaces, one delete for each character", () => {
  expect(keys("go 👍 hi", `${PAD}go to`, "insertReplacementText")).toBe(`${"\x7f".repeat(4)}to`);
});

it("sends a new line as Return", () => {
  expect(keys("", `${PAD}ls\n`, "insertLineBreak")).toBe("ls\r");
});

it("leaves it to the program how much there is to delete", () => {
  expect(keys("", "", "deleteContentBackward")).toBe("\x7f");
  expect(keys("", "", "deleteWordBackward")).toBe("\x17");
  expect(keys("", "", "deleteSoftLineBackward")).toBe("\x15");
  // What the field does hold is deleted as it was there.
  expect(keys("one two", `${PAD}one `, "deleteWordBackward")).toBe("\x7f\x7f\x7f");
});
