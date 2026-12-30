import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Relay" />;
}

const feature: FeatureModule = {
  id: "relay",
  title: "Relay",
  area: "settings",
  order: 50,
  Panel,
};

export default feature;
