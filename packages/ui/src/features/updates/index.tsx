import type { FeatureModule } from "../types";
import { UpdatesBackground } from "./Background";
import { UpdatesPanel } from "./Panel";
import { updatesAvailable } from "./store";
import "./updates.css";

const feature: FeatureModule = {
  id: "updates",
  title: "Updates",
  area: "settings",
  // Last: it is also the About page.
  order: 90,
  keywords: ["version", "about", "upgrade", "release"],
  // Only the Mac app can update itself.
  available: updatesAvailable,
  Panel: UpdatesPanel,
  Background: UpdatesBackground,
};

export default feature;
