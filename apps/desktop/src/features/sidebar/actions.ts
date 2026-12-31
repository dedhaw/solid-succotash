/** What a workspace row's hover buttons do: show its folder, and close it. */
import { confirm, toast } from "../../app/overlays";
import { leaveWorktree, useWorkspace, type Workspace } from "../../app/workspace/store";
import { refreshWorktrees, worktreeListed } from "../../app/workspace/sync";
import { DaemonError } from "../../lib/daemon";
import { NativeUnavailableError, revealInFileManager } from "../../lib/native";
import { useAgentData } from "../agents/agentData";
import { adoptWorktree } from "../agents/chat";
import { activity, createWorktree, inUseAt, NO_ACTIVITY, removeWorktree } from "../worktrees/api";

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** Shows the workspace's folder in Finder (or this system's file manager). */
export async function revealWorkspace(workspace: Workspace): Promise<void> {
  try {
    await revealInFileManager(workspace.path);
  } catch (failure) {
    // Not being in the desktop app says all of it; anything else (the folder
    // is gone, the file manager did not start) is about this folder.
    toast(
      failure instanceof NativeUnavailableError
        ? failure.message
        : `Could not show ${workspace.path}: ${messageOf(failure)}`,
    );
  }
}

/** How long the confirm waits for the daemon to say what runs in the folder. */
const IN_USE_WAIT_MS = 1500;

/**
 * What is still running in a worktree, as a sentence, or null: nothing is,
 * or the daemon did not say in time (the confirm is not held up for it).
 */
async function stillRunning(path: string): Promise<string | null> {
  const late = new Promise<typeof NO_ACTIVITY>((resolve) =>
    setTimeout(() => resolve(NO_ACTIVITY), IN_USE_WAIT_MS),
  );
  return inUseAt(await Promise.race([activity(), late]), path);
}

/**
 * Closes a workspace: after a confirm, its worktree folder is deleted from
 * disk (the branch is kept). The confirm says so when agents or terminals
 * are still running in it. git refuses while the folder has uncommitted
 * changes; that is asked about once more before forcing. The main worktree
 * cannot be closed. Closing the selected workspace shows the one used before
 * it (main when there is none): never the welcome screen.
 */
export async function closeWorkspace(workspace: Workspace): Promise<void> {
  const repo = useWorkspace.getState().repo;
  if (workspace.main || !repo || repo.provisional) return;
  const running = await stillRunning(workspace.path);
  const sure = await confirm({
    title: `Close ${workspace.branch}?`,
    body: `This deletes the worktree folder ${workspace.path} from disk. The branch is kept.${
      running ? ` ${running[0]?.toUpperCase()}${running.slice(1)}` : ""
    }`,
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

/** A name as typed, as a branch name: no spaces around it, dashes for those inside. */
export function branchName(typed: string): string {
  return typed.trim().replace(/\s+/g, "-");
}

/**
 * Gives a draft workspace its name: a worktree is created for that branch
 * (an existing branch is checked out, as "New workspace" does), and the draft
 * becomes that workspace, selected if it was. Chats that began in the draft
 * go with it: each is handed the worktree, and its agent is told to work
 * there. Rejects with the daemon's message when the worktree cannot be made;
 * the draft is then as it was.
 */
export async function nameDraft(draft: Workspace, typed: string): Promise<void> {
  const { repo, workspaces } = useWorkspace.getState();
  const name = branchName(typed);
  if (!draft.draft || !repo || repo.provisional || name === "") return;
  // Already named, or discarded: there is nothing to make a worktree for.
  if (!workspaces.some((workspace) => workspace.id === draft.id)) return;
  const created = await createWorktree({ repo: repo.id, branch: name });
  // The draft may have got a chat while the worktree was being made.
  const now = useWorkspace.getState().workspaces.find((workspace) => workspace.id === draft.id);
  for (const chat of now?.draft?.chats ?? draft.draft.chats) {
    try {
      useAgentData.getState().noteChat(await adoptWorktree(chat, created.path));
    } catch {
      // The chat is gone, or the daemon is older: it stays in the main worktree.
    }
  }
  if (!(await worktreeListed(created.path))) {
    throw new Error(`${name} was created at ${created.path}, but the daemon does not list it yet.`);
  }
  // False when the draft was closed, or its agent made a worktree, meanwhile.
  useWorkspace.getState().resolveDraft(draft.id, created.path);
}
