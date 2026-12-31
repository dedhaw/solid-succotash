/**
 * The "draw" tab kind: one Diagrams tab browses every diagram of the selected
 * workspace, as in the design (its tab is labelled "Diagrams", with the list
 * inside). The diagram it shows is the tab's `ref`, so it survives a reload
 * and a move to another pane. See docs/ui-shell.md.
 */
import { useCallback } from "react";
import { ShapesIcon } from "../../app/icons/ws";
import type { TabKindDef, TabViewProps } from "../tabs";
import { DiagramsView } from "./DiagramsPanel";
import { fileToRef, refToFile, setTabRef } from "./ref";

function DiagramsTab({ tab, visible }: TabViewProps) {
  const tabId = tab.id;
  const onFile = useCallback(
    (file: string | null) => setTabRef(tabId, file ? fileToRef(file) : undefined),
    [tabId],
  );
  return <DiagramsView visible={visible} file={refToFile(tab.ref)} onFile={onFile} />;
}

const tab: TabKindDef = {
  kind: "draw",
  feature: "diagrams",
  label: "Diagrams",
  Icon: ShapesIcon,
  View: DiagramsTab,
};

export default tab;
