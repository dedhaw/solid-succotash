import type { FeatureModule } from "../types";
import { WorktreesPanel } from "./Panel";

const feature: FeatureModule = {
  id: "worktrees",
  title: "Worktrees",
  area: "sidebar",
  order: 10,
  Panel: WorktreesPanel,
};

export default feature;
