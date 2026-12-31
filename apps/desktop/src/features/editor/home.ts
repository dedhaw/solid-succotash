/**
 * The folder an editor tab stands in: the worktree of the workspace whose
 * stage holds the tab. Not the selected worktree: a tab of another workspace
 * stays mounted while it is hidden, and must not follow the selection
 * (docs/ui-shell.md, "A stage per workspace"). With no repository open it is
 * the active worktree, if any.
 */
import { useShell } from "../../app/store";
import { tabWorkspace, useWorkspace } from "../../app/workspace/store";

export function useTabRoot(tab: { id: string; ws?: string | null }): string | null {
  const home = useWorkspace((state) => tabWorkspace(state, tab)?.path ?? null);
  const active = useShell((state) => state.activeWorktree);
  return home ?? active;
}
