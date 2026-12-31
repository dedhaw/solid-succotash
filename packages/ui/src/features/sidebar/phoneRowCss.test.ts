import { expect, it } from "vitest";
import mobile from "../../app/mobile.css?raw";

const kept = (acts: string) =>
  Number(
    mobile.match(
      new RegExp(`\\.sb-wt-main\\.${acts} > \\.sb-row-wt \\{\\s*padding-right: (\\d+)px`),
    )?.[1],
  );

it("keeps a worktree's row clear of its 44px buttons on a phone", () => {
  expect(kept("sb-acted")).toBeGreaterThanOrEqual(44);
  expect(kept("sb-acts-2")).toBeGreaterThanOrEqual(88);
});
