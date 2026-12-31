import type { FeatureModule } from "../types";
import { AgentsPanel } from "./AgentsPanel";

const feature: FeatureModule = {
  id: "agents",
  title: "Agents",
  area: "main",
  order: 5,
  Panel: AgentsPanel,
};

export default feature;
