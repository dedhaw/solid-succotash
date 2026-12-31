import { expect, it } from "vitest";
import sheet from "./agent.css?raw";

it("opens the effort menu beside Start to the left, where the pane does not cut it", () => {
  expect(sheet).toMatch(
    /\.ag-term-actions \.ag-effort-menu \{\s*right: 0;\s*left: auto;[^}]*50cqh/,
  );
  expect(sheet).toMatch(/\.ag-term-empty \{\s*container-type: size;/);
  expect(sheet).toMatch(/\.ag-term-actions \{\s*display: flex;\s*align-items: center;/);
});
