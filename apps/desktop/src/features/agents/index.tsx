import type { FeatureModule } from "../types";
import { AgentsPanel } from "./AgentsPanel";

const feature: FeatureModule = {
  id: "agents",
  title: "Agents",
  area: "sidebar",
  order: 20,
  Panel: AgentsPanel,
};

export default feature;
