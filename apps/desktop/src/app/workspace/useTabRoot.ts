/**
 * The folder a tab stands in: its own worktree (`Tab.wt`), else the current
 * worktree of the workspace whose stage holds the tab. Not the selected
 * worktree: a tab of another workspace stays mounted while it is hidden, and
 * must not follow the selection (docs/ui-shell.md, "A stage per workspace").
 */
import { useRef } from "react";
import { tabRoot, useWorkspace } from "./store";

/**
 * The tab's folder, kept up to date. While the tab's workspace cannot be told
 * (it is parked and its worktree is no longer listed) it is the folder the
 * tab last stood in, never the selected workspace's.
 */
export function useTabRoot(tab: { id: string; ws?: string | null; wt?: string }): string | null {
  const root = useWorkspace((state) => tabRoot(state, tab));
  const last = useRef<string | null>(null);
  if (root !== null) last.current = root;
  return root ?? last.current;
}
