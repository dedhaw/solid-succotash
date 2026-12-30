import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Machines" />;
}

const feature: FeatureModule = {
  id: "network",
  title: "Machines",
  area: "settings",
  order: 10,
  Panel,
};

export default feature;
