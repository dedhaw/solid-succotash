import type { FeatureModule } from "../types";
import { WindowsPanel } from "./Panel";
import { mountWidgetChrome } from "./WidgetChrome";
import "./windows.css";

export type { PopOutOptions, WindowInfo, WindowKind } from "./api";
export {
  closeAllWindows,
  closeWindow,
  focusWindow,
  listWindows,
  onWindowsChanged,
  popOut,
} from "./api";

// Every window loads this module through the registry; in a widget window it
// adds the widget header. A no-op everywhere else.
mountWidgetChrome();

const feature: FeatureModule = {
  id: "windows",
  title: "Windows",
  area: "settings",
  order: 30,
  Panel: WindowsPanel,
};

export default feature;
