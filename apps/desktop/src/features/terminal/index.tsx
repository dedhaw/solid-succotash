import type { FeatureModule } from "../types";
import { TerminalBackground } from "./Background";
import { TerminalPanel } from "./TerminalPanel";

const feature: FeatureModule = {
  id: "terminal",
  title: "Terminal",
  area: "main",
  order: 10,
  // What a pop-out window (`?view=terminal`) shows. In the workspace window a
  // terminal is a tab: `tab.tsx`.
  Panel: TerminalPanel,
  Background: TerminalBackground,
};

export default feature;
