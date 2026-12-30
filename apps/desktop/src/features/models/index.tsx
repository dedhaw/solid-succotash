import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Local models" />;
}

const feature: FeatureModule = {
  id: "models",
  title: "Local models",
  area: "settings",
  order: 40,
  Panel,
};

export default feature;
