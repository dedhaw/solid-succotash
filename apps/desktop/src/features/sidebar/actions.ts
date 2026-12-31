/** What a workspace row's hover buttons do: show its folder, and close it. */
import { confirm, toast } from "../../app/overlays";
import { leaveWorktree, useWorkspace, type Workspace } from "../../app/workspace/store";
import { refreshWorktrees } from "../../app/workspace/sync";
import { DaemonError } from "../../lib/daemon";
import { fileManagerName, revealInFileManager } from "../../lib/native";
import { removeWorktree } from "../worktrees/api";

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** Shows the workspace's folder in Finder (or this system's file manager). */
export async function revealWorkspace(workspace: Workspace): Promise<void> {
  try {
    await revealInFileManager(workspace.path);
  } catch (failure) {
    toast(`Could not open ${fileManagerName()}: ${messageOf(failure)}`);
  }
}

/**
 * Closes a workspace: after a confirm, its worktree folder is deleted from
 * disk (the branch is kept). git refuses while the folder has uncommitted
 * changes; that is asked about once more before forcing. The main worktree
 * cannot be closed. Closing the selected workspace shows the one used before
 * it (main when there is none): never the welcome screen.
 */
export async function closeWorkspace(workspace: Workspace): Promise<void> {
  const repo = useWorkspace.getState().repo;
  if (workspace.main || !repo || repo.provisional) return;
  const sure = await confirm({
    title: `Close ${workspace.branch}?`,
    body: `This deletes the worktree folder ${workspace.path} from disk. The branch is kept.`,
    confirmLabel: "Close and delete folder",
    danger: true,
  });
  if (!sure) return;
  try {
    try {
      await removeWorktree(repo.id, workspace.path);
    } catch (failure) {
      // Only git saying no is worth forcing; a dropped connection is not.
      if (!(failure instanceof DaemonError && failure.code === "invalid")) throw failure;
      const force = await confirm({
        title: `Delete ${workspace.branch} anyway?`,
        body: failure.message,
        confirmLabel: "Delete anyway",
        danger: true,
      });
      if (!force) return;
      await removeWorktree(repo.id, workspace.path, true);
    }
  } catch (failure) {
    toast(`Could not close ${workspace.branch}: ${messageOf(failure)}`);
    return;
  }
  toast(`Deleted ${workspace.path}`);
  // Straight to the workspace used before it, without waiting for the list.
  leaveWorktree(workspace.path);
  await refreshWorktrees();
}
