import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Editor" />;
}

const feature: FeatureModule = {
  id: "editor",
  title: "Editor",
  area: "main",
  order: 20,
  Panel,
};

export default feature;
