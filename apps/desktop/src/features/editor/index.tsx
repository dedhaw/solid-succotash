import type { FeatureModule } from "../types";
import { EditorPanel } from "./EditorPanel";

const feature: FeatureModule = {
  id: "editor",
  title: "Editor",
  area: "main",
  order: 20,
  Panel: EditorPanel,
};

export default feature;
