import type { FeatureModule } from "../types";
import { TerminalPanel } from "./TerminalPanel";

const feature: FeatureModule = {
  id: "terminal",
  title: "Terminal",
  area: "main",
  order: 10,
  Panel: TerminalPanel,
};

export default feature;
