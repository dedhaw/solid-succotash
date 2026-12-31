/**
 * The "editor" tab kind: one tab is one file, named by the tab's `ref`
 * (`open.ts`). A tab with no `ref` is an untitled buffer
 * beside the file tree. See docs/ui-shell.md.
 */
import { CodeIcon } from "../../app/icons/ws";
import { setCloseGuard } from "../../app/workspace/store";
import type { TabKindDef } from "../tabs";
import { EditorTabLabel, EditorTabView, guardClose } from "./EditorTab";

// A file with unsaved changes, or an untitled tab with text, asks before its tab closes.
setCloseGuard("editor", guardClose);

const tab: TabKindDef = {
  kind: "editor",
  feature: "editor",
  label: "Editor",
  Icon: CodeIcon,
  View: EditorTabView,
  Label: EditorTabLabel,
};

export default tab;
