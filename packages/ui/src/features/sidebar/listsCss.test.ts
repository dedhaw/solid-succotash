import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const sheet = readFileSync("src/features/sidebar/sidebar.css", "utf8");
const phone = readFileSync("src/app/mobile.css", "utf8");
const rule = (css: string, selector: string) =>
  css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";

it("Workspaces takes the room the tray has left, so the lists under it stand at the tray's end", () => {
  expect(rule(sheet, ".sb-ws-sec")).toContain("flex: 1 1 auto;");
  // It still gives way to them, down to its own rows or its share of the tray.
  expect(rule(sheet, ".sb-ws-sec")).toContain("min-height: min(var(--sb-ws-need, 0px), 55%);");
  expect(rule(sheet, ".sb-tools")).toContain("flex: none;");
});

it("a phone's drawer keeps its lists one after another", () => {
  expect(rule(phone, "  .sb-ws-sec")).toContain("flex: 0 1 auto;");
});
