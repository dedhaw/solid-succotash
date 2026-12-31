import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffView, hunkHeader } from "./Diff";

const lines = () => [...document.querySelectorAll(".ag-diff-line")].map((line) => line.textContent);

describe("DiffView", () => {
  it("draws each line with its sign, added and removed lines in their colours", () => {
    render(
      <DiffView
        hunks={[
          { old_start: 12, new_start: 12, lines: [" const a = 1;", "-old();", "+new();", " "] },
        ]}
      />,
    );
    expect(lines()).toEqual([" const a = 1;", "-old();", "+new();", " "]);
    const [same, removed, added] = [...document.querySelectorAll(".ag-diff-line")];
    expect(same).not.toHaveClass("ag-diff-add", "ag-diff-del");
    expect(removed).toHaveClass("ag-diff-del");
    expect(added).toHaveClass("ag-diff-add");
    expect(document.querySelector(".ag-diff-at")).toHaveTextContent("@@ -12,3 +12,3 @@");
    expect(screen.getByRole("group", { name: "Changes" })).toBeInTheDocument();
  });

  it("draws no line numbers when they are not known", () => {
    render(
      <DiffView
        hunks={[
          { old_start: 0, new_start: 0, lines: ["-a", "+b"] },
          { old_start: 0, new_start: 0, lines: ["+c"] },
        ]}
      />,
    );
    expect(document.querySelector(".ag-diff-at")).toBeNull();
    expect(document.querySelectorAll(".ag-diff-hunk")).toHaveLength(2);
    expect(lines()).toEqual(["-a", "+b", "+c"]);
  });

  it("heads a new file as git does", () => {
    expect(hunkHeader({ old_start: 0, new_start: 1, lines: ["+a", "+b"] })).toBe("@@ -0,0 +1,2 @@");
    expect(hunkHeader({ old_start: 0, new_start: 0, lines: ["+a"] })).toBeNull();
  });

  it("says when there is more than it shows, and names the file when asked to", () => {
    const { rerender } = render(
      <DiffView hunks={[{ old_start: 1, new_start: 1, lines: ["+a"] }]} />,
    );
    expect(document.querySelector(".ag-diff-more")).toBeNull();
    expect(document.querySelector(".ag-diff-path")).toBeNull();

    rerender(
      <DiffView
        hunks={[{ old_start: 1, new_start: 1, lines: ["+a"] }]}
        truncated
        path="lib/a.ts"
      />,
    );
    expect(document.querySelector(".ag-diff-more")).toHaveTextContent("… more not shown");
    expect(document.querySelector(".ag-diff-path")).toHaveTextContent("lib/a.ts");
    expect(screen.getByRole("group", { name: "Changes to lib/a.ts" })).toBeInTheDocument();
  });

  it("draws nothing odd for a diff with no hunks", () => {
    render(<DiffView hunks={[]} truncated />);
    expect(lines()).toEqual([]);
    expect(document.querySelector(".ag-diff-more")).toBeInTheDocument();
  });
});
