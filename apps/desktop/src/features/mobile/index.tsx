import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Connection" />;
}

const feature: FeatureModule = {
  id: "mobile",
  title: "Connection",
  area: "settings",
  order: 60,
  Panel,
};

export default feature;
