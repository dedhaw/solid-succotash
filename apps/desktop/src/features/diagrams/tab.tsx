/**
 * The "draw" tab kind. For now the view is the whole Diagrams panel as it was
 * in the old shell: one shared panel, so open one tab of this kind at a time.
 * Its owner replaces this file. See docs/ui-shell.md.
 */
import { Shapes } from "lucide-react";
import type { TabKindDef } from "../tabs";
import { DiagramsPanel } from "./DiagramsPanel";

const tab: TabKindDef = {
  kind: "draw",
  feature: "diagrams",
  label: "Diagrams",
  Icon: Shapes,
  View: () => <DiagramsPanel />,
};

export default tab;
