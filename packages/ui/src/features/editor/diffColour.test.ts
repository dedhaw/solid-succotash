import { describe, expect, it } from "vitest";
import { parseDiff } from "../environment/diff";
import { changedRanges, colourDiff } from "./diffColour";

const marked = (before: string, after: string) => {
  const found = changedRanges(before, after);
  return (
    found && [
      found[0].map(([from, to]) => before.slice(from, to)),
      found[1].map(([from, to]) => after.slice(from, to)),
    ]
  );
};

describe("the changed part of a line", () => {
  it("is whole words, and only those that differ", () => {
    expect(marked("  port = get('PORT', 8000)", "  port = get('PORT', 8080)")).toEqual([
      ["8000"],
      ["8080"],
    ]);
    expect(marked("import { money } from x;", "import { money, type Currency } from x;")).toEqual([
      [],
      [", type Currency"],
    ]);
    expect(marked("a(one, keep, two)", "a(1, keep, 2)")).toEqual([
      ["one", "two"],
      ["1", "2"],
    ]);
  });

  it("is the indent, when only that changed", () => {
    expect(marked("    color: red;", "  color: red;")).toEqual([["    "], ["  "]]);
  });

  it("is nothing for two lines with little in common, or very long ones", () => {
    expect(marked("return next;", "const total = lines.reduce(add, 0);")).toBeNull();
    expect(marked(`${"a ".repeat(1500)}x`, `${"a ".repeat(1500)}y`)).toBeNull();
  });
});

describe("the colours of a diff", () => {
  const rows = parseDiff(
    [
      "@@ -1,3 +1,4 @@",
      ' import a from "a";',
      "-const n = 1; // one",
      "+const n = 2; // one",
      "+/* over",
      "+   lines */",
      "\\ No newline at end of file",
    ].join("\n"),
  );
  const drawn = (path: string) => {
    const colours = colourDiff(rows, path);
    return rows.map((row) => colours.get(row));
  };

  it("keep every character of every line", () => {
    for (const path of ["a.ts", "a.py", "a.md", "a.html", "a.txt"]) {
      drawn(path).forEach((segments, index) => {
        if (segments) expect(segments.map((each) => each.text).join("")).toBe(rows[index]?.text);
      });
    }
  });

  it("are the code's, on both sides, over several lines, with the change marked", () => {
    const [, context, before, after, over, lines, note] = drawn("a.ts");
    const of = (segments: typeof before, text: string) =>
      segments?.find((segment) => segment.text === text);
    expect(of(context, "import")?.code).toBe("code-keyword");
    expect(of(context, '"a"')?.code).toBe("code-string");
    expect(of(before, "1")).toEqual({ text: "1", code: "code-type", changed: true });
    expect(of(after, "2")).toEqual({ text: "2", code: "code-type", changed: true });
    expect(of(after, "// one")).toEqual({ text: "// one", code: "code-comment", changed: false });
    expect(over).toEqual([{ text: "/* over", code: "code-comment", changed: false }]);
    expect(lines).toEqual([{ text: "   lines */", code: "code-comment", changed: false }]);
    expect(note).toBeUndefined();
  });

  it("are only the marks in a file of no known language", () => {
    const [, context, before] = drawn("a.txt");
    expect(context).toBeUndefined();
    expect(before?.filter((segment) => segment.changed).map((segment) => segment.text)).toEqual([
      "1",
    ]);
    expect(before?.every((segment) => segment.code === "")).toBe(true);
  });
});
