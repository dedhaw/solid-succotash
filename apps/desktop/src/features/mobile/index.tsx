import type { FeatureModule } from "../types";
import { ConnectionPanel } from "./ConnectionPanel";
import { ConnectScreen } from "./ConnectScreen";
import "./mobile.css";

const feature: FeatureModule = {
  id: "mobile",
  title: "Connection",
  area: "settings",
  order: 60,
  Panel: ConnectionPanel,
  Background: ConnectScreen,
};

export default feature;
