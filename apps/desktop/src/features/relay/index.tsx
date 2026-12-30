import type { FeatureModule } from "../types";
import { RelayPanel } from "./RelayPanel";

const feature: FeatureModule = {
  id: "relay",
  title: "Relay",
  area: "settings",
  order: 50,
  Panel: RelayPanel,
};

export default feature;
