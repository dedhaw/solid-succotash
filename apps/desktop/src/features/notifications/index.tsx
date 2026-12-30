import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Notifications" />;
}

const feature: FeatureModule = {
  id: "notifications",
  title: "Notifications",
  area: "settings",
  order: 20,
  Panel,
};

export default feature;
