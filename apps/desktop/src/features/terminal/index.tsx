import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Terminal" />;
}

const feature: FeatureModule = {
  id: "terminal",
  title: "Terminal",
  area: "main",
  order: 10,
  Panel,
};

export default feature;
