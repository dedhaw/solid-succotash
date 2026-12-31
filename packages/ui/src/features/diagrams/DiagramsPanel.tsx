import { useEffect, useState } from "react";
import { useShell } from "../../app/store";
import "./diagrams.css";
import { ScratchDiagram } from "./ScratchDiagram";
import { WorktreeDiagrams } from "./WorktreeDiagrams";

/** True in a pop-out window showing only this panel (`?view=diagrams`). */
function isPopOut(): boolean {
  return new URLSearchParams(window.location.search).get("view") === "diagrams";
}

export interface DiagramsViewProps {
  /** The view is on screen. Nothing is loaded, least of all the drawing library, before it first is. */
  visible: boolean;
  /** The diagram to show: a file name in the worktree's `diagrams/` folder. */
  file?: string | null;
  /** Called with the file that is shown now, or null when none is. */
  onFile?: (file: string | null) => void;
  /**
   * The worktree whose diagrams these are. Default: the selected one. A tab
   * gives its own workspace's, which stays the same while another is selected.
   */
  worktree?: string | null;
}

/**
 * The diagrams of the selected workspace: the list, the open diagram and the
 * frame around the canvas. Without a workspace it is the scratch diagram.
 */
export function DiagramsView({ visible, file, onFile, worktree: own }: DiagramsViewProps) {
  const active = useShell((state) => state.activeWorktree);
  const worktree = own === undefined ? active : own;

  const [seen, setSeen] = useState(visible);
  useEffect(() => {
    if (visible) setSeen(true);
  }, [visible]);
  if (!seen) return null;

  const root = worktree ? worktree.replace(/\/+$/, "") || "/" : null;
  // Keyed by worktree: switching flushes the open diagram and starts clean.
  return root ? (
    <WorktreeDiagrams key={root} root={root} visible={visible} file={file} onFile={onFile} />
  ) : (
    <ScratchDiagram visible={visible} />
  );
}

/**
 * The feature's panel: what a pop-out window (`?view=diagrams`) shows. In the
 * workspace window the Diagrams tab (`tab.tsx`) is used instead; it keeps the
 * open diagram in the tab. Here it is kept for as long as the window is open.
 */
export function DiagramsPanel() {
  const visible = useShell((state) => state.activeMain === "diagrams") || isPopOut();
  const [file, setFile] = useState<string | null>(null);
  return <DiagramsView visible={visible} file={file} onFile={setFile} />;
}
