import { notOnHandheld } from "../../lib/touch";
import type { FeatureModule } from "../types";
import { WorktreesPanel } from "./Panel";
import { PullFeedback } from "./PullFeedback";
import { SetupBackground } from "./SetupNotice";

/** The Settings page: the list under the same heading and width as its neighbours. */
function WorktreesPage() {
  return (
    <div className="worktrees-page">
      <h2>Worktrees</h2>
      <WorktreesPanel />
    </div>
  );
}

/** Mounted once in every workspace window. */
function WorktreesBackground() {
  return (
    <>
      <SetupBackground />
      <PullFeedback />
    </>
  );
}

const feature: FeatureModule = {
  id: "worktrees",
  title: "Worktrees",
  area: "settings",
  order: 18,
  // Registers and removes repositories, which a phone leaves to the computer.
  available: notOnHandheld,
  Panel: WorktreesPage,
  Background: WorktreesBackground,
};

export default feature;
