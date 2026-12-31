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

it("keeps the pills and the row beside Start inside a pane narrower than they are", () => {
  expect(rule(".ag-pills")).toContain("flex-wrap: wrap;");
  expect(rule(".ag-term-actions")).toContain("flex-wrap: wrap;");
  expect(rule(".ag-effort .ag-mode")).toContain("text-overflow: ellipsis;");
});

it("takes no room for the folded selector, which would let the pane scroll sideways", () => {
  expect(rule(".ag-sel")).toContain("overflow: hidden;");
  // Shown, its corner stands outside it.
  expect(rule('.ag-root[data-solo="true"] .ag-sel')).toContain("overflow: visible;");
});

it("lets no menu keep a least width that its pane does not have", () => {
  expect(rule(".ag-slash")).toContain("min-width: 0;");
  // Two classes: `.ag-menu`, further down, says 220px.
  expect(rule(".ag-menu.ag-effort-menu")).toContain("min-width: 160px;");
});
