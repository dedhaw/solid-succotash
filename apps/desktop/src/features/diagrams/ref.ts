/**
 * Which diagram a Diagrams tab shows is its `ref` (docs/ui-shell.md): the
 * file's path in the worktree, `diagrams/<name>.excalidraw`, so it survives a
 * reload and a move to another pane.
 */
import { activeTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { DIAGRAMS_DIR, isDiagramFile } from "./names";

/** The file name a ref names, or null when it is not a diagram's. */
export function refToFile(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const file = ref.slice(ref.lastIndexOf("/") + 1);
  return isDiagramFile(file) ? file : null;
}

export function fileToRef(file: string): string {
  return `${DIAGRAMS_DIR}/${file}`;
}

/**
 * Records what a tab shows. The store has no action for this (a ref is
 * otherwise set when a tab opens), so the panes are replaced here, as its own
 * actions do; the store saves them like any other change.
 */
export function setTabRef(tabId: string, ref: string | undefined): void {
  useWorkspace.setState((state) => {
    const pane = state.panes.find((candidate) => candidate.tabs.some((tab) => tab.id === tabId));
    const tab = pane?.tabs.find((candidate) => candidate.id === tabId);
    if (!pane || !tab || tab.ref === ref) return state;
    const next = { ...tab };
    if (ref === undefined) delete next.ref;
    else next.ref = ref;
    return {
      panes: state.panes.map((candidate) =>
        candidate === pane
          ? { ...pane, tabs: pane.tabs.map((other) => (other === tab ? next : other)) }
          : candidate,
      ),
    };
  });
}

/**
 * Shows a diagram file (a name, or a path ending in one) in the Diagrams tab:
 * the open one if there is one, else a new tab. For whoever lists files or
 * reports that an agent wrote one.
 */
export function openDiagram(path: string): void {
  const file = refToFile(path);
  const store = useWorkspace.getState();
  if (!file) {
    store.openTab("draw");
    return;
  }
  const ref = fileToRef(file);
  // The visible Diagrams tab first, so a diagram beside an agent is the one that changes.
  const panes = store.panes;
  const pane =
    panes.find((candidate) => activeTab(candidate)?.kind === "draw") ??
    panes.find((candidate) => candidate.tabs.some((tab) => tab.kind === "draw"));
  const tab = pane
    ? activeTab(pane)?.kind === "draw"
      ? activeTab(pane)
      : pane.tabs.find((candidate) => candidate.kind === "draw")
    : undefined;
  if (!pane || !tab) {
    store.openTab("draw", { ref });
    return;
  }
  setTabRef(tab.id, ref);
  store.activateTab(pane.id, tab.id);
}
