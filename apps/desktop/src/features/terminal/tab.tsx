/**
 * The "term" tab kind: one tab is one daemon terminal, named by `tab.ref`.
 * See docs/ui-shell.md and docs/features/terminal.md.
 */
import { Terminal } from "lucide-react";
import type { TabKindDef } from "../tabs";
import { TerminalTab, TerminalTabLabel } from "./TerminalTab";

const tab: TabKindDef = {
  kind: "term",
  feature: "terminal",
  label: "Terminal",
  Icon: Terminal,
  View: TerminalTab,
  Label: TerminalTabLabel,
};

export default tab;
