/**
 * The sidebar's workspace rows as places to drop something on: a tab dragged
 * from a strip (`tabDrag.ts`) or from its sidebar row, a branch dragged from
 * under a workspace (`features/sidebar/drag.ts`).
 *
 * The contract with the sidebar is in the DOM: each workspace's item is
 * `.sb-ws-list > .sb-ws[data-ws="<workspace id>"]`. This module measures
 * those, lights the one that would take the drop (`data-drop`), and does the
 * drop of a tab.
 */
import { toast } from "../overlays";
import { tabTitle } from "../workspace/model";
import { findTabAnywhere, showTab, tabHome, useWorkspace } from "../workspace/store";

/** A workspace's item in the sidebar, as the pointer sees it: what shows of it in the scrolling list. */
export interface RowBox {
  id: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
  element: HTMLElement;
}

const ROWS = ".sb-ws-list > .sb-ws[data-ws]";

/** The workspace rows on screen, top to bottom. None while the sidebar is the pill. */
export function workspaceRows(): RowBox[] {
  const rows: RowBox[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(ROWS)) {
    if (element.classList.contains("sb-leaving") || element.closest("[inert]")) continue;
    const id = element.dataset.ws;
    const list = element.parentElement;
    if (!id || !list) continue;
    const box = element.getBoundingClientRect();
    const clip = list.getBoundingClientRect();
    // What the list has scrolled out of sight takes no drop.
    const top = Math.max(box.top, clip.top);
    const bottom = Math.min(box.bottom, clip.bottom);
    if (bottom <= top) continue;
    rows.push({ id, top, bottom, left: box.left, right: box.right, element });
  }
  return rows;
}

/** The row under a point, if any. */
export function rowAt(x: number, y: number, rows: RowBox[]): RowBox | null {
  return (
    rows.find((row) => x >= row.left && x <= row.right && y >= row.top && y < row.bottom) ?? null
  );
}

/** Lights the workspace row that would take the drop; null: none. */
export function markDrop(id: string | null): void {
  for (const element of document.querySelectorAll<HTMLElement>(ROWS)) {
    if (id !== null && element.dataset.ws === id) element.dataset.drop = "into";
    else delete element.dataset.drop;
  }
}

/**
 * Whether a tab can be dropped into a workspace: an open tab that is not
 * there already, and not an agent's. An agent belongs to the workspace of the
 * worktree it is at home in (`homeOf`), and its tab goes where it goes.
 */
export function takesTab(tabId: string, workspaceId: string): boolean {
  const state = useWorkspace.getState();
  const hit = findTabAnywhere(state, (tab) => tab.id === tabId);
  if (!hit || hit.tab.kind === "agent") return false;
  if (!state.workspaces.some((workspace) => workspace.id === workspaceId)) return false;
  return tabHome(state, tabId) !== workspaceId;
}

/** Whether some workspace on screen would take the tab. */
export function tabHasSomewhere(tabId: string): boolean {
  return workspaceRows().some((row) => takesTab(tabId, row.id));
}

/**
 * Moves a tab into another workspace: it keeps its id, so its terminal,
 * page or file stays as it is, and goes on working in the folder it was in.
 * The selection does not change; the toast's Show goes there.
 */
export function dropTabOnWorkspace(tabId: string, workspaceId: string): boolean {
  if (!takesTab(tabId, workspaceId)) return false;
  const { workspaces, moveTabToWorkspace } = useWorkspace.getState();
  const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
  const tab = findTabAnywhere(useWorkspace.getState(), (other) => other.id === tabId)?.tab;
  if (!workspace || !tab) return false;
  if (!moveTabToWorkspace(tabId, workspaceId, { keepRoot: true })) return false;
  const name = tabTitle(tab);
  toast(name ? `Moved ${name} to ${workspace.name}` : `Moved the tab to ${workspace.name}`, {
    action: { label: "Show", run: () => showTab(tabId) },
  });
  return true;
}
