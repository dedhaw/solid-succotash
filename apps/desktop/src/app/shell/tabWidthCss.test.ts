import { expect, it } from "vitest";
import agent from "../../features/agents/agent.css?raw";
import stage from "./stage.css?raw";

// The row of tabs is as wide as its tabs: a share of it would cut a tab that is alone.
it("measures the tab in front against the strip, not against the row it is in", () => {
  for (const [sheet, tab] of [
    [stage, ".st-tab.st-active"],
    [agent, '.st-tab.st-active[data-kind="agent"]'],
  ] as const) {
    const rule = sheet.slice(sheet.indexOf(`\n${tab} {`)).split("}")[0];
    expect(rule).toMatch(/max-width: min\(\d+px, calc\(100cqw - 44px\)\);/);
  }
});
