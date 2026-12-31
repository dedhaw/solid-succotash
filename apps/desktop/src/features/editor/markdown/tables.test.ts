import { describe, expect, it } from "vitest";
import { destination, slugOf } from "./links";
import { cellChange, editTable, parseTable, writeTable } from "./tables";

const TABLE = "| Name   | Use |\n| :----- | --: |\n| a \\| b | 1   |\n| c      |";

const put = (source: string, row: number, column: number, text: string) => {
  const change = cellChange(source, row, column, text);
  return change ? source.slice(0, change.from) + change.insert + source.slice(change.to) : source;
};

describe("tables", () => {
  it("reads cells, escaped pipes, alignment and short rows", () => {
    expect(parseTable(TABLE)).toEqual({
      align: ["left", "right"],
      rows: [
        ["Name", "Use"],
        ["a | b", "1"],
        ["c", ""],
      ],
    });
  });
  it("changes one cell and nothing else", () => {
    expect(put(TABLE, 1, 1, "2|3")).toBe(TABLE.replace("| 1   |", "| 2\\|3   |"));
    expect(put(TABLE, 1, 1, "1")).toBe(TABLE);
    expect(put(TABLE, 2, 1, "x")).toBe(TABLE.replace("| c      |", "| c | x |"));
    expect(put("|a|b|\n|-|-|\n|  |2|", 1, 0, "q")).toBe("|a|b|\n|-|-|\n| q |2|");
    expect(put("a | b\n--|--\n1 | 2", 1, 0, "")).toBe("a | b\n--|--\n|  | 2 |");
  });
  it("adds and removes rows and columns", () => {
    const model = parseTable("| a | b |\n| --- | --- |\n| 1 | 2 |");
    const write = (...args: [Parameters<typeof editTable>[1], number, number]) => {
      const next = editTable(model, ...args);
      return next && writeTable(next);
    };
    expect(write("rowBelow", 0, 0)).toBe("| a | b |\n| --- | --- |\n|  |  |\n| 1 | 2 |");
    expect(write("columnRight", 0, 1)).toBe("| a | b |  |\n| --- | --- | --- |\n| 1 | 2 |  |");
    expect(write("deleteRow", 1, 0)).toBe("| a | b |\n| --- | --- |");
    expect(write("deleteColumn", 0, 0)).toBe("| b |\n| --- |\n| 2 |");
  });
});

it("reads where links lead", () => {
  const to = (target: string) => destination(target, "/r/app", "docs/a.md");
  expect(to("https://x.y/z")).toEqual({ kind: "web", url: "https://x.y/z" });
  expect(to("b%20c.md#top")).toEqual({ kind: "file", path: "docs/b c.md", outside: false });
  expect(to("../README.md")).toEqual({ kind: "file", path: "README.md", outside: false });
  expect(to("../../other/x")).toEqual({ kind: "file", path: "/r/other/x", outside: true });
  expect(to("#Set-up")).toEqual({ kind: "heading", slug: "set-up" });
  expect(to("javascript:alert(1)")).toBeNull();
  expect(slugOf("Go to file & line!")).toBe("go-to-file--line");
});
