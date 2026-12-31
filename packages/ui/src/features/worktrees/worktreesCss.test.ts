import { expect, it } from "vitest";
import sheet from "./worktrees.css?raw";

it("gives a branch a line of its own where the list is narrow", () => {
  expect(sheet).toMatch(/\.wt-item \{\s*container: wt-item \/ inline-size;/);
  const narrow = sheet.slice(sheet.indexOf("@container wt-item"));
  expect(narrow).toMatch(/flex-wrap: wrap;/);
  expect(narrow).toMatch(/> \.wt-select \{\s*flex-basis: 100%;/);
});
