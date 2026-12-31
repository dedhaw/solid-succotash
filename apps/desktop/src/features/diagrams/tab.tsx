/**
 * The "draw" tab kind: one Diagrams tab browses every diagram of its
 * workspace, as in the design (its tab is labelled "Diagrams", with the list
 * inside). The diagram it shows is the tab's `ref`, so it survives a reload
 * and a move to another pane. See docs/ui-shell.md.
 */
import { useCallback } from "react";
import { ShapesIcon } from "../../app/icons/ws";
import { useShell } from "../../app/store";
import { tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabViewProps } from "../tabs";
import { DiagramsView } from "./DiagramsPanel";
import { displayName } from "./names";
import { fileToRef, refToFile } from "./ref";

function DiagramsTab({ tab, visible }: TabViewProps) {
  const tabId = tab.id;
  // The tab's own workspace, not the selected one: the view stays mounted,
  // hidden, while another workspace is selected, and keeps its diagram.
  const home = useWorkspace((state) => tabWorkspace(state, tab)?.path ?? null);
  const active = useShell((state) => state.activeWorktree);
  const onFile = useCallback(
    (file: string | null) =>
      // The tab is named after the diagram it shows, for the strip and the sidebar.
      useWorkspace.getState().updateTab(tabId, {
        ref: file ? fileToRef(file) : undefined,
        title: file ? displayName(file) : undefined,
      }),
    [tabId],
  );
  return (
    <DiagramsView
      visible={visible}
      file={refToFile(tab.ref)}
      onFile={onFile}
      worktree={home ?? active}
    />
  );
}

const tab: TabKindDef = {
  kind: "draw",
  feature: "diagrams",
  label: "Diagrams",
  Icon: ShapesIcon,
  View: DiagramsTab,
};

export default tab;
