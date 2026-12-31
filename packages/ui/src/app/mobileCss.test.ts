import { expect, it } from "vitest";
import sheet from "./mobile.css?raw";

it("ends the row of Settings sections before the close button", () => {
  const nav = sheet.match(/\.settings-nav \{[^}]*overflow-x: auto[^}]*\}/)?.[0] ?? "";
  // Padding is inside what scrolls: the names slide through it, under the button.
  expect(nav).not.toMatch(/padding:[^;]*52px/);
  expect(nav).toMatch(/border-right: 52px solid/);
});
