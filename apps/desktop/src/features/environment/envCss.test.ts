import { expect, it } from "vitest";
import sheet from "./env.css?raw";

const shrink = (name: string) =>
  Number(sheet.match(new RegExp(`\\.${name} \\{\\s*flex: \\d+ (\\d+) auto`))?.[1]);

it("lets what is beside an agent's name give way before the name does", () => {
  expect(shrink("env-aname")).toBe(1);
  expect(shrink("env-aharness")).toBeGreaterThanOrEqual(1000);
  expect(shrink("env-awt")).toBeGreaterThanOrEqual(1000);
});
