import type { FeatureModule } from "../types";
import { DiagramsPanel } from "./DiagramsPanel";

const feature: FeatureModule = {
  id: "diagrams",
  title: "Diagrams",
  area: "main",
  order: 40,
  Panel: DiagramsPanel,
};

export default feature;
