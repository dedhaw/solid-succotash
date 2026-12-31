import type { FeatureModule } from "../types";
import { SearchBackground } from "./Background";

// Search has no panel of its own: its results are rows of the command
// palette, and a chosen one opens in an editor tab.
const feature: FeatureModule = {
  id: "search",
  title: "Search",
  area: "background",
  order: 0,
  Panel: () => null,
  Background: SearchBackground,
};

export default feature;
