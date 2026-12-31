import type { FeatureModule } from "../types";
import { EditorBackground } from "./Background";
import { EditorPanel } from "./EditorPanel";

const feature: FeatureModule = {
  id: "editor",
  title: "Editor",
  area: "main",
  order: 20,
  // In a pane the editor is a tab per file (`tab.tsx`). A window of its own
  // (`?view=editor`) has no Files tray, so it keeps the panel with the tree.
  Panel: EditorPanel,
  Background: EditorBackground,
};

export default feature;
