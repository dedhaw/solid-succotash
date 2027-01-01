import { isMac } from "../../app/commands";
import { notOnTouch } from "../../lib/touch";
import type { FeatureDef, FeatureModule } from "../types";
import { TerminalBackground } from "./Background";
import { SettingsPanel } from "./SettingsPanel";
import { TerminalPanel } from "./TerminalPanel";

const terminal: FeatureDef = {
  id: "terminal",
  title: "Terminal",
  area: "main",
  order: 10,
  // What a pop-out window (`?view=terminal`) shows. In the workspace window a
  // terminal is a tab: `tab.tsx`.
  Panel: TerminalPanel,
  Background: TerminalBackground,
};

const settings: FeatureDef = {
  id: "terminal-settings",
  title: "Terminal",
  area: "settings",
  // After Chats (17).
  order: 18,
  keywords: ["option", "meta", "alt", "keyboard", "accents"],
  available: notOnTouch,
  Panel: SettingsPanel,
};

// All there is to set is what a Mac's Option key does.
const features: FeatureModule = isMac() ? [terminal, settings] : terminal;

export default features;
