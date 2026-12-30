import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Browser" />;
}

const feature: FeatureModule = {
  id: "browser",
  title: "Browser",
  area: "main",
  order: 30,
  Panel,
};

export default feature;
