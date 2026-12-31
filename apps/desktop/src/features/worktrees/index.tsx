import type { FeatureModule } from "../types";
import { WorktreesPanel } from "./Panel";
import { PullFeedback } from "./PullFeedback";

/** The Settings page: the list under the same heading and width as its neighbours. */
function WorktreesPage() {
  return (
    <div className="worktrees-page">
      <h2>Worktrees</h2>
      <WorktreesPanel />
    </div>
  );
}

const feature: FeatureModule = {
  id: "worktrees",
  title: "Worktrees",
  area: "settings",
  order: 18,
  Panel: WorktreesPage,
  Background: PullFeedback,
};

export default feature;
