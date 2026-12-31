import type { FeatureModule } from "../types";
import { Background } from "./Background";
import { ConnectionPanel } from "./ConnectionPanel";
import "./mobile.css";

const feature: FeatureModule = {
  id: "mobile",
  title: "Connection",
  area: "settings",
  order: 60,
  Panel: ConnectionPanel,
  Background,
};

export default feature;
