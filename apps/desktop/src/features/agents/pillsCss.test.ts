import { expect, it } from "vitest";
import sheet from "./agent.css?raw";

const rule = (selector: string) => sheet.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";

it("gives the mode and the effort a line of their own where both do not fit", () => {
  // `auto`: as wide as what is in it. A fixed width let the effort run out of the pane.
  expect(rule(".ag-pills")).toMatch(/flex: 1 1 auto;\s*max-width: 100%;/);
  expect(rule(".ag-row")).toContain("flex-wrap: wrap-reverse;");
});

it("does not count what stands beside them", () => {
  for (const beside of [".ag-pills > .sl-root", ".ag-mcp-note", ".ag-limit"]) {
    expect(rule(beside)).toMatch(/^\s*width: 0;/m);
  }
});
