import type { FeatureModule } from "../types";
import { Background } from "./Background";
import { RelayPanel } from "./RelayPanel";

const feature: FeatureModule = {
  id: "relay",
  title: "Relay",
  area: "settings",
  order: 50,
  Panel: RelayPanel,
  Background,
};

export default feature;
