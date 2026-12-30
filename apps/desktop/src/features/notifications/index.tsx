import type { FeatureModule } from "../types";
import { Background } from "./Background";
import { Panel } from "./Panel";
import "./notifications.css";

const feature: FeatureModule = {
  id: "notifications",
  title: "Notifications",
  area: "settings",
  order: 20,
  Panel,
  Background,
};

export default feature;
