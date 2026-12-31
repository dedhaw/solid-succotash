import type { FeatureModule } from "../types";
import { WorktreesPanel } from "./Panel";

const feature: FeatureModule = {
  id: "worktrees",
  title: "Worktrees",
  area: "settings",
  order: 15,
  Panel: WorktreesPanel,
};

export default feature;
