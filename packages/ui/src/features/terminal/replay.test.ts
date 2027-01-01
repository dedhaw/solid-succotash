import { beforeEach, expect, it } from "vitest";
import { isAnswer, setShown, wasShown } from "./replay";

beforeEach(() => localStorage.clear());

it("tells an answer of the terminal from keys", () => {
  // What are you, where is the cursor, is this mode on, which background.
  for (const answer of ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[12;1R", "\x1b[0n", "\x1b[?2026;2$y"])
    expect(isAnswer(answer)).toBe(true);
  expect(isAnswer("\x1b]11;rgb:1b1b/1919/1717\x1b\\")).toBe(true);
  for (const typed of [
    "c",
    "\x1b",
    "\x1b[A",
    "\x1bOA",
    "\x1b[1;5C",
    "\x1b[3~",
    "\x1b[200~c\x1b[201~",
  ])
    expect(isAnswer(typed)).toBe(false);
});

it("remembers the terminals shown, the newest 256", () => {
  for (let count = 0; count <= 256; count += 1) setShown(`t${count}`);
  expect(wasShown("t0")).toBe(false);
  expect(wasShown("t1")).toBe(true);
  expect(wasShown("t256")).toBe(true);
});
