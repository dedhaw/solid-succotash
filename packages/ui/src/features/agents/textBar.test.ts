import { expect, it } from "vitest";
import { holdsQuote, isCommand } from "./composer";
import { fenced, withoutMentions } from "./textBar";

// Each of these but the last three was read by Claude Code 2.1.352 when it was in a message.
it.each([
  ["@a.txt", "\\@a.txt"],
  ["see @/etc/hosts and @../b", "see \\@/etc/hosts and \\@../b"],
  ['see @"a b.txt"', 'see \\@"a b.txt"'],
  ["one\n@a.txt\t@b.txt", "one\n\\@a.txt\t\\@b.txt"],
  ["a\u00a0@a.txt\u2028@b.txt\ufeff@c.txt", "a\u00a0\\@a.txt\u2028\\@b.txt\ufeff\\@c.txt"],
  ["\u3002@a.txt", "\u3002\\@a.txt"],
  ["(@a.txt)", "(\\@a.txt)"],
  ["me@example.com", "me@example.com"],
  ["\\@a.txt", "\\@a.txt"],
])("names no file: %j", (text, plain) => {
  expect(withoutMentions(text)).toBe(plain);
});

it("knows a quote of the app in a text, and not a fence of the person's own", () => {
  expect(holdsQuote(`!\n\n${fenced("a ``` b", "text")}`)).toBe(true);
  expect(holdsQuote(`/fix it\n${fenced("-a\n+b", "diff")}`)).toBe(true);
  expect(holdsQuote("/fix it\n```diff\n-a\n```")).toBe(false);
  expect(holdsQuote("a quoted word")).toBe(false);
});

it("knows a command", () => {
  expect(["!", "!ls", "/clear", "\n /clear"].map(isCommand)).toEqual([true, true, true, true]);
  expect(["", " !ls", "see /etc"].map(isCommand)).toEqual([false, false, false]);
});
