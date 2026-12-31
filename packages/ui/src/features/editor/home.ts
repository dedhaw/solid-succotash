/**
 * The folder an editor tab stands in: the worktree of the workspace whose
 * stage holds the tab, not the selected worktree (docs/ui-shell.md, "A stage
 * per workspace"). With no repository open it is the active worktree, if any.
 */
export { useTabRoot } from "../../app/workspace/useTabRoot";
