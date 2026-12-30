import { useEffect, useState } from "react";
import { useShell } from "../../app/store";
import "./diagrams.css";
import { ScratchDiagram } from "./ScratchDiagram";
import { WorktreeDiagrams } from "./WorktreeDiagrams";

/** True in a pop-out window showing only this panel (`?view=diagrams`). */
function isPopOut(): boolean {
  return new URLSearchParams(window.location.search).get("view") === "diagrams";
}

export function DiagramsPanel() {
  const worktree = useShell((state) => state.activeWorktree);
  const visible = useShell((state) => state.activeMain === "diagrams") || isPopOut();

  // The shell mounts every panel at start-up and hides all but one. Nothing is
  // loaded, least of all the drawing library, until this one is first shown.
  const [seen, setSeen] = useState(visible);
  useEffect(() => {
    if (visible) setSeen(true);
  }, [visible]);
  if (!seen) return null;

  const root = worktree ? worktree.replace(/\/+$/, "") || "/" : null;
  // Keyed by worktree: switching flushes the open diagram and starts clean.
  return root ? <WorktreeDiagrams key={root} root={root} visible={visible} /> : <ScratchDiagram />;
}
