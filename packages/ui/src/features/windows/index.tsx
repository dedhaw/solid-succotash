import { notOnTouch } from "../../lib/touch";
import type { FeatureModule } from "../types";
import { WindowsCommands } from "./Background";
import { startIntentBridge } from "./intents";
import { WindowsPanel } from "./Panel";
import { mountWidgetChrome } from "./WidgetChrome";
import "./windows.css";

export type { PopOutOptions, WindowInfo, WindowKind } from "./api";
export {
  closeAllWindows,
  closeWindow,
  focusWindow,
  listWindows,
  newWorkspaceWindow,
  onWindowsChanged,
  popOut,
} from "./api";

// Every window loads this module through the registry; in a widget window it
// adds the widget header. A no-op everywhere else.
mountWidgetChrome();

// Likewise in every window: a pop-out passes requests for a panel it does not
// show (an agent's terminal, a link) on to the main window. See `intents.ts`.
const stopIntentBridge = startIntentBridge();
import.meta.hot?.dispose(stopIntentBridge);

const feature: FeatureModule = {
  id: "windows",
  title: "Windows",
  area: "settings",
  order: 30,
  available: notOnTouch,
  Panel: WindowsPanel,
  Background: WindowsCommands,
};

export default feature;
