/**
 * Dragging in the sidebar, with a mouse or a pen:
 *
 * - a workspace's row, to another place among the pinned ones or among the
 *   rest (`placeWorkspace`);
 * - a branch nested under a workspace, onto another workspace (it joins it)
 *   or between rows (a workspace of its own, there);
 * - an open tab's row (Terminals, Browsers, Editors, Drawings), onto a
 *   workspace: the tab moves into it.
 *
 * The thin pointer layer, like the stage's `tabDrag.ts`: it measures the
 * rows, asks `dropGeometry.ts`, and draws the answer (a copy of the row under
 * the pointer, the row that would take the drop, a line between rows). What
 * it sets on the page is its own: the ghost, the line, `data-*` attributes.
 * Nothing is selected by a drag.
 */
import { DRAG_START } from "../../app/shell/stageGeometry";
import {
  dropTabOnWorkspace,
  markDrop,
  type RowBox,
  rowAt,
  takesTab,
  workspaceRows,
} from "../../app/shell/workspaceDrop";
import { useWorkspace, type Workspace, workspaceOfPath } from "../../app/workspace/store";
import { isGroup, moveToWorkspace } from "./actions";
import { branchDrop, type RowDrop, sameDrop, workspaceDrop } from "./dropGeometry";

export type DragSource =
  | { kind: "workspace"; id: string }
  | { kind: "worktree"; path: string; branch: string; from: string }
  | { kind: "tab"; tabId: string };

interface Drag {
  source: DragSource;
  ghost: HTMLElement;
  /** The item (`li`) the drag started on: dimmed while it lasts. */
  item: HTMLElement | null;
  line: HTMLElement | null;
  offX: number;
  drop: RowDrop | null;
  uneat: () => void;
}

let dnd: Drag | null = null;

/** How far under the pointer the copy of the row is carried. */
const GHOST_BELOW = 10;

/** True while a sidebar row is being dragged. */
export function rowDragActive(): boolean {
  return dnd !== null;
}

/** The workspaces a branch can join: those the daemon keeps as groups, never main's, never a draft. */
export function takesBranch(workspace: Workspace | undefined, from: string): boolean {
  return (
    workspace !== undefined &&
    isGroup(workspace) &&
    !workspace.main &&
    !workspace.draft &&
    workspace.id !== from
  );
}

/** The scrolling list the workspace rows are in, and the box the line between rows is drawn in. */
function listOf(rows: RowBox[]): { list: HTMLElement; wrap: HTMLElement } | null {
  const list = rows[0]?.element.parentElement;
  const wrap = list?.parentElement;
  return list && wrap ? { list, wrap } : null;
}

function targetAt(drag: Drag, x: number, y: number): RowDrop | null {
  const rows = workspaceRows();
  const { source } = drag;
  if (source.kind === "tab") {
    const row = rowAt(x, y, rows);
    return row && takesTab(source.tabId, row.id) ? { kind: "into", id: row.id } : null;
  }
  const place = listOf(rows);
  if (!place) return null;
  const box = place.wrap.getBoundingClientRect();
  // Beside the list, or past its ends, is nowhere: the drop changes nothing.
  if (x < box.left || x > box.right || y < box.top - 12 || y > box.bottom + 24) return null;
  const { workspaces } = useWorkspace.getState();
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  if (source.kind === "workspace") {
    const moved = byId.get(source.id);
    if (!moved || moved.draft) return null;
    const peers = rows.filter((row) => {
      const other = byId.get(row.id);
      return other && !other.draft && (other.pinned ?? false) === (moved.pinned ?? false);
    });
    return workspaceDrop(y, peers, source.id);
  }
  // A draft is this window's own, listed last: a branch lands before the drafts.
  const listed = rows.filter((row) => !byId.get(row.id)?.draft);
  return branchDrop(y, listed, source.from, (id) => takesBranch(byId.get(id), source.from));
}

function show(drag: Drag, drop: RowDrop | null) {
  if (sameDrop(drag.drop, drop)) return;
  drag.drop = drop;
  markDrop(drop?.kind === "into" ? drop.id : null);
  if (drop?.kind !== "before") {
    drag.line?.remove();
    drag.line = null;
    return;
  }
  const place = listOf(workspaceRows());
  if (!place) return;
  if (!drag.line) {
    drag.line = document.createElement("span");
    drag.line.className = "sb-ins";
    drag.line.setAttribute("aria-hidden", "true");
  }
  if (drag.line.parentElement !== place.wrap) place.wrap.append(drag.line);
  const box = place.wrap.getBoundingClientRect();
  const top = Math.min(Math.max(drop.y - box.top, 0), box.height);
  drag.line.style.transform = `translateY(${top.toFixed(1)}px)`;
}

/** Near the list's top or bottom edge the list scrolls under the pointer. */
function scrollNear(y: number) {
  const list = listOf(workspaceRows())?.list;
  if (!list || list.scrollHeight <= list.clientHeight) return;
  const box = list.getBoundingClientRect();
  if (y < box.top + 22) list.scrollTop -= 10;
  else if (y > box.bottom - 22) list.scrollTop += 10;
}

function begin(handle: HTMLElement, source: DragSource, x0: number): Drag {
  const box = handle.getBoundingClientRect();
  const inner = handle.cloneNode(true) as HTMLElement;
  for (const id of inner.querySelectorAll("[id]")) id.removeAttribute("id");
  inner.removeAttribute("id");
  inner.removeAttribute("data-command");
  // Not lit as the selected row, the tab in front or the current worktree: it is on its way.
  inner.classList.remove("sb-sel", "sb-active", "sb-cur");
  const ghost = document.createElement("div");
  ghost.className = "sb-ghost";
  ghost.dataset.kind = source.kind;
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.style.width = `${box.width}px`;
  ghost.append(inner);
  document.body.append(ghost);
  const item = handle.closest<HTMLElement>("li");
  if (item) item.dataset.dragging = "";
  document.documentElement.classList.add("sb-dragging");

  // The click that ends the drag must not also select the row.
  const eat = (clicked: MouseEvent) => {
    clicked.stopPropagation();
    clicked.preventDefault();
    window.removeEventListener("click", eat, true);
  };
  window.addEventListener("click", eat, true);
  return {
    source,
    ghost,
    item,
    line: null,
    offX: x0 - box.left,
    drop: null,
    uneat: () => setTimeout(() => window.removeEventListener("click", eat, true), 0),
  };
}

function move(drag: Drag, event: PointerEvent) {
  const x = event.clientX - drag.offX;
  // Under the pointer, not over it: the line between rows and the row lit for the drop stay in sight.
  const y = event.clientY + GHOST_BELOW;
  drag.ghost.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
  scrollNear(event.clientY);
  show(drag, targetAt(drag, event.clientX, event.clientY));
}

/** What a drop does. Nothing on screen waits for the daemon but the branch itself. */
async function commit(source: DragSource, drop: RowDrop): Promise<void> {
  const state = useWorkspace.getState();
  if (source.kind === "tab") {
    if (drop.kind === "into") dropTabOnWorkspace(source.tabId, drop.id);
    return;
  }
  if (source.kind === "workspace") {
    if (drop.kind === "before") state.placeWorkspace(source.id, drop.id);
    return;
  }
  const worktree = { path: source.path, branch: source.branch };
  if (drop.kind === "into") {
    const target = state.workspaces.find((workspace) => workspace.id === drop.id);
    if (takesBranch(target, source.from)) await moveToWorkspace(worktree, target ?? null);
    return;
  }
  // A workspace of its own, listed where it was dropped.
  if (!(await moveToWorkspace(worktree, null))) return;
  const made = workspaceOfPath(source.path);
  if (made && made.id !== source.from) useWorkspace.getState().placeWorkspace(made.id, drop.id);
}

function end(drag: Drag, drop: boolean) {
  const target = drop ? drag.drop : null;
  dnd = null;
  markDrop(null);
  drag.line?.remove();
  if (drag.item) delete drag.item.dataset.dragging;
  document.documentElement.classList.remove("sb-dragging");
  drag.uneat();
  drag.ghost.classList.add("sb-gone");
  setTimeout(() => drag.ghost.remove(), 140);
  if (target) void commit(drag.source, target);
}

/**
 * Call from the `pointerdown` of a row (`handle` is the row's button).
 * Nothing happens until the pointer has travelled a few pixels, so a click
 * still does what a click does. A finger scrolls the list; it does not drag.
 */
export function armRowDrag(event: PointerEvent, handle: HTMLElement, source: DragSource): void {
  if (event.button !== 0 || event.pointerType === "touch" || dnd) return;
  if ((event.target as Element | null)?.closest?.("input, select, a, [role='menu']")) return;
  const x0 = event.clientX;
  const y0 = event.clientY;

  const moved = (at: PointerEvent) => {
    if (!dnd) {
      if (Math.hypot(at.clientX - x0, at.clientY - y0) < DRAG_START) return;
      if (!handle.isConnected) {
        stop();
        return;
      }
      dnd = begin(handle, source, x0);
    }
    move(dnd, at);
  };
  const up = () => {
    stop();
    if (dnd) end(dnd, true);
  };
  const cancel = () => {
    stop();
    if (dnd) end(dnd, false);
  };
  const key = (pressed: KeyboardEvent) => {
    if (pressed.key !== "Escape" || !dnd) return;
    pressed.preventDefault();
    pressed.stopPropagation();
    cancel();
  };
  function stop() {
    window.removeEventListener("pointermove", moved, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("keydown", key, true);
  }
  window.addEventListener("pointermove", moved, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("keydown", key, true);
}
