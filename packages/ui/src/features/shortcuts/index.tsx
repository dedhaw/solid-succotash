import { notOnTouch } from "../../lib/touch";
import type { FeatureModule } from "../types";
import { ShortcutsPanel } from "./Panel";
import "./shortcuts.css";

// The page has no command of its own: the shell's "Open Keyboard shortcuts
// settings" opens it, found by the keywords below. It has no key either:
// Mod+/ (the usual one) is the editor's "toggle comment".
const feature: FeatureModule = {
  id: "shortcuts",
  title: "Keyboard shortcuts",
  area: "settings",
  order: 70,
  keywords: ["keys", "keybindings", "key bindings", "keymap", "hotkeys"],
  available: notOnTouch,
  Panel: ShortcutsPanel,
};

export default feature;
