import type { FeatureModule } from "../types";
import { BrowserBackground } from "./Background";
import { Browser } from "./Browser";

const feature: FeatureModule = {
  id: "browser",
  title: "Browser",
  area: "main",
  order: 30,
  // What the pop-out window shows. In a workspace window pages are pane tabs: tab.tsx.
  Panel: Browser,
  Background: BrowserBackground,
};

export default feature;
