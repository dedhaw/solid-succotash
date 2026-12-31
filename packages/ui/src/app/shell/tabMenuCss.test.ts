import { expect, it } from "vitest";
import sheet from "./stage.css?raw";

it("lets the new-tab menu be as narrow as its pane", () => {
  expect(sheet).toMatch(/\.st-menu \{[^}]*min-width: min\(200px, calc\(100% - 20px\)\);/);
});
