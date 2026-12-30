import type { FeatureModule } from "../types";
import { Browser } from "./Browser";

const feature: FeatureModule = {
  id: "browser",
  title: "Browser",
  area: "main",
  order: 30,
  Panel: Browser,
};

export default feature;
