import { Placeholder } from "../../app/Placeholder";
import type { FeatureModule } from "../types";

export interface PopOutOptions {
  /** A small always-on-top window with no shell chrome. */
  widget?: boolean;
}

/**
 * Opens a feature's panel in its own window. The shell's pop-out button calls
 * this. The window should load `index.html?view=<featureId>` (plus `&widget=1`
 * for widgets); `App` already renders that URL as a single panel.
 *
 * Scaffold stub: implemented by the `windows` feature pull request.
 */
export async function popOut(featureId: string, options: PopOutOptions = {}): Promise<void> {
  console.warn("popOut is not implemented yet", featureId, options);
}

function Panel() {
  return <Placeholder name="Windows" />;
}

const feature: FeatureModule = {
  id: "windows",
  title: "Windows",
  area: "settings",
  order: 30,
  Panel,
};

export default feature;
