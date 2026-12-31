/**
 * The "editor" tab kind. For now the view is the whole Editor panel as it was
 * in the old shell: one shared panel, so open one tab of this kind at a time.
 * Its owner replaces this file. See docs/ui-shell.md.
 */
import { FileCode } from "lucide-react";
import type { TabKindDef } from "../tabs";
import { EditorPanel } from "./EditorPanel";

const tab: TabKindDef = {
  kind: "editor",
  feature: "editor",
  label: "Editor",
  Icon: FileCode,
  View: () => <EditorPanel />,
};

export default tab;
