import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Agents" />;
}

const feature: FeatureModule = {
  id: "agents",
  title: "Agents",
  area: "sidebar",
  order: 20,
  Panel,
};

export default feature;
