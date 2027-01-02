/**
 * Which kinds of tab can be opened here. The one place that says it: menus,
 * lists, commands and links ask, and none of them knows about phones.
 *
 * In the phone layout a workspace has agents, terminals and the review of its
 * changes only (docs/features/mobile.md). The review is an editor tab
 * (`openReview`), opened from the top bar and the new-tab menu: files are not. A tab of another kind that is already open, in a
 * window that became narrow or a layout saved before, stays open and in view:
 * it may hold text nobody saved.
 */
import { useSyncExternalStore } from "react";
import type { TabKind } from "../app/workspace/model";
import { isNarrow, subscribeNarrow } from "./mobile/drawer";

const PHONE_KINDS: readonly TabKind[] = ["agent", "term"];

/** Whether a new tab of this kind can be opened here now. */
export function isOffered(kind: TabKind): boolean {
  return PHONE_KINDS.includes(kind) || !isNarrow();
}

/** `isOffered`, kept current while drawing. */
export function useOffered(kind: TabKind): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => isOffered(kind),
    () => true,
  );
}
