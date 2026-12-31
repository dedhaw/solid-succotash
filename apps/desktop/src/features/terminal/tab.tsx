/**
 * The "term" tab kind. For now the view is the whole Terminal panel as it was
 * in the old shell: one shared panel, so open one tab of this kind at a time.
 * Its owner replaces this file. See docs/ui-shell.md.
 */
import { SquareTerminal } from "lucide-react";
import type { TabKindDef } from "../tabs";
import { TerminalPanel } from "./TerminalPanel";

const tab: TabKindDef = {
  kind: "term",
  feature: "terminal",
  label: "Terminal",
  Icon: SquareTerminal,
  View: () => <TerminalPanel />,
};

export default tab;
