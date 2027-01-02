/**
 * Where something dragged over the Workspaces list would land, as pure
 * functions: `drag.ts` measures the rows and draws the answer.
 */

/** A workspace's item in the list, top to bottom, in the pointer's space. */
export interface Slot {
  id: string;
  top: number;
  bottom: number;
}

/**
 * `into`: the workspace takes what is dragged. `before`: it lands between
 * rows, before the workspace `id` (null: after the last one); `y` is where
 * the line between them is drawn.
 */
export type RowDrop =
  { kind: "into"; id: string } | { kind: "before"; id: string | null; y: number };

/** How near a row's edge (px) a branch is dropped between rows, not into one. */
export const EDGE_PX = 7;

export function sameDrop(a: RowDrop | null, b: RowDrop | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind || a.id !== b.id) return false;
  return a.kind === "into" || a.y === (b as { y: number }).y;
}

/** Between which of `rows` a point is: before the first one whose middle is below it. */
export function insertionAt(y: number, rows: readonly Slot[]): RowDrop | null {
  if (rows.length === 0) return null;
  for (const row of rows) {
    if (y < (row.top + row.bottom) / 2) return { kind: "before", id: row.id, y: row.top };
  }
  const last = rows[rows.length - 1] as Slot;
  return { kind: "before", id: null, y: last.bottom };
}

/**
 * Where a dragged workspace would stand: among `peers`, the rows it may move
 * between (the pinned ones, or the rest). Null where it stands already.
 */
export function workspaceDrop(y: number, peers: readonly Slot[], id: string): RowDrop | null {
  const drop = insertionAt(y, peers);
  if (drop?.kind !== "before") return null;
  const at = peers.findIndex((row) => row.id === id);
  const next = at < 0 ? undefined : (peers[at + 1]?.id ?? null);
  // Before itself, or before the row after it: no move.
  return drop.id === id || (at >= 0 && drop.id === next) ? null : drop;
}

/**
 * Where a dragged branch would land: into the workspace under the pointer
 * (`accepts` says which take it), or, near a row's edge and under the last
 * row, between rows: a workspace of its own there. Nothing over the workspace
 * it is in (`own`), nor over one that does not take it.
 */
export function branchDrop(
  y: number,
  rows: readonly Slot[],
  own: string,
  accepts: (id: string) => boolean,
): RowDrop | null {
  const last = rows[rows.length - 1];
  if (!last) return null;
  if (y >= last.bottom) return { kind: "before", id: null, y: last.bottom };
  const at = rows.findIndex((row) => y >= row.top && y < row.bottom);
  const row = rows[at];
  if (!row) return null;
  const between = (index: number): RowDrop => {
    const above = rows[index - 1];
    const below = rows[index];
    return {
      kind: "before",
      id: below?.id ?? null,
      y: below ? below.top : (above?.bottom ?? 0),
    };
  };
  if (row.id !== own) {
    if (y - row.top < EDGE_PX) return between(at);
    if (row.bottom - y <= EDGE_PX) return between(at + 1);
  }
  if (row.id === own || !accepts(row.id)) return null;
  return { kind: "into", id: row.id };
}
