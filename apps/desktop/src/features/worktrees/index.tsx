import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

function Panel() {
  return <Placeholder name="Worktrees" />;
}

const feature: FeatureModule = {
  id: "worktrees",
  title: "Worktrees",
  area: "sidebar",
  order: 10,
  Panel,
};

export default feature;
