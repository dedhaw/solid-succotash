/**
 * The order the sidebar lists a repository's workspaces in, as the person
 * arranged it: the pinned ones first, then the rest, then the drafts. Main is
 * pinned until it is unpinned. Pure: the store keeps the arrangement and
 * saves it with the window's layout.
 */

export interface Arrangement {
  /** Workspace ids in the order they were last arranged. One not in here lists after those that are. */
  order: string[];
  /** Pinned or not, by workspace id, where the person chose. Not in here: main is pinned, the others are not. */
  pins: Record<string, boolean>;
}

/** What the arrangement needs to know of a workspace. */
export interface Arranged {
  id: string;
  main: boolean;
  draft?: unknown;
}

export const NO_ARRANGEMENT: Arrangement = { order: [], pins: {} };

/** Whether a workspace stands with the pinned ones. A draft never does. */
export function isPinned(workspace: Arranged, arrangement: Arrangement): boolean {
  if (workspace.draft) return false;
  return arrangement.pins[workspace.id] ?? workspace.main;
}

/** 0: pinned, 1: the rest, 2: drafts. A workspace only moves among those of its own group. */
function groupOf(workspace: Arranged, arrangement: Arrangement): number {
  if (workspace.draft) return 2;
  return isPinned(workspace, arrangement) ? 0 : 1;
}

/**
 * `list` in the arranged order. Within a group: by place in `order`; one the
 * order does not hold comes after those it does (main before), as listed.
 */
export function arrange<T extends Arranged>(list: readonly T[], arrangement: Arrangement): T[] {
  const place = new Map(arrangement.order.map((id, index) => [id, index]));
  const rank = (workspace: T) =>
    place.get(workspace.id) ?? (workspace.main ? -1 : Number.POSITIVE_INFINITY);
  return list
    .map((workspace, index) => ({ workspace, index, group: groupOf(workspace, arrangement) }))
    .sort((a, b) => {
      if (a.group !== b.group) return a.group - b.group;
      const byOrder = rank(a.workspace) - rank(b.workspace);
      // Two the order does not hold: Infinity - Infinity is not a number.
      return Number.isNaN(byOrder) || byOrder === 0 ? a.index - b.index : byOrder;
    })
    .map((entry) => entry.workspace);
}

/** The arrangement that lists `sorted` as it is: what is gone from the list is forgotten. */
function record(sorted: readonly Arranged[], pins: Record<string, boolean>): Arrangement {
  const listed = sorted.filter((workspace) => !workspace.draft);
  const kept: Record<string, boolean> = {};
  for (const workspace of listed) {
    const pinned = pins[workspace.id];
    // Only a choice that differs from what it would be anyway is worth keeping.
    if (pinned !== undefined && pinned !== workspace.main) kept[workspace.id] = pinned;
  }
  return { order: listed.map((workspace) => workspace.id), pins: kept };
}

/**
 * Moves a workspace to stand before `beforeId` (null: last). It stays in its
 * group: a place in the group above is the group's start, one in a group
 * below its end. A draft, or an id the list does not hold, changes nothing.
 */
export function place(
  list: readonly Arranged[],
  arrangement: Arrangement,
  id: string,
  beforeId: string | null,
): Arrangement {
  const sorted = arrange(list, arrangement);
  const moved = sorted.find((workspace) => workspace.id === id);
  if (!moved || moved.draft || id === beforeId) return arrangement;
  const group = groupOf(moved, arrangement);
  const rest = sorted.filter((workspace) => workspace !== moved);
  const before = beforeId === null ? undefined : rest.find((other) => other.id === beforeId);
  let at: number;
  if (before && groupOf(before, arrangement) === group) at = rest.indexOf(before);
  else if (before && groupOf(before, arrangement) < group) {
    at = rest.findIndex((other) => groupOf(other, arrangement) >= group);
    if (at < 0) at = rest.length;
  } else {
    // Last of its group: before the first of a group below.
    at = rest.findIndex((other) => groupOf(other, arrangement) > group);
    if (at < 0) at = rest.length;
  }
  rest.splice(at, 0, moved);
  return record(rest, arrangement.pins);
}

/**
 * Pins a workspace (it becomes the last of the pinned ones) or unpins it (the
 * first of the rest). A draft, or one already so, changes nothing.
 */
export function pin(
  list: readonly Arranged[],
  arrangement: Arrangement,
  id: string,
  pinned: boolean,
): Arrangement {
  const sorted = arrange(list, arrangement);
  const moved = sorted.find((workspace) => workspace.id === id);
  if (!moved || moved.draft || isPinned(moved, arrangement) === pinned) return arrangement;
  const pins = { ...arrangement.pins, [id]: pinned };
  const rest = sorted.filter((workspace) => workspace !== moved);
  // The boundary between the pinned and the rest, without the one that crosses it.
  let at = rest.findIndex((other) => groupOf(other, arrangement) > 0);
  if (at < 0) at = rest.length;
  rest.splice(at, 0, moved);
  return record(rest, pins);
}

/** An arrangement read from storage: anything else than ids and booleans is dropped. */
export function arrangementOf(order: unknown, pins: unknown): Arrangement {
  const ids = Array.isArray(order)
    ? order.filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  const chosen: Record<string, boolean> = {};
  if (pins && typeof pins === "object") {
    for (const [id, pinned] of Object.entries(pins)) {
      if (typeof pinned === "boolean") chosen[id] = pinned;
    }
  }
  return { order: [...new Set(ids)], pins: chosen };
}
