/**
 * The "term" tab kind: one tab is one daemon terminal, named by `tab.ref`.
 * See docs/ui-shell.md and docs/features/terminal.md.
 */
import { TermIcon } from "../../app/icons/ws";
import type { TabKindDef } from "../tabs";
import { TerminalTab, TerminalTabLabel } from "./TerminalTab";

const tab: TabKindDef = {
  kind: "term",
  feature: "terminal",
  label: "Terminal",
  Icon: TermIcon,
  View: TerminalTab,
  Label: TerminalTabLabel,
};

export default tab;
