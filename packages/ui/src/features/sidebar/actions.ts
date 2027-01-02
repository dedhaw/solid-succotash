/**
 * What a workspace row's hover buttons do: show its folder, close it (every
 * worktree it holds), add a worktree to it, rename it; and what a nested
 * worktree's do: move it to another workspace, remove it.
 */
import { confirm, toast } from "../../app/overlays";
import { branchTitle } from "../../app/workspace/naming";
import {
  leaveWorktree,
  selectWorktree,
  useWorkspace,
  type Workspace,
  type WorkspaceWorktree,
} from "../../app/workspace/store";
import { refreshWorktrees, worktreeListed } from "../../app/workspace/sync";
import { DaemonError } from "../../lib/daemon";
import { NativeUnavailableError, revealInFileManager } from "../../lib/native";
import { useAgentData } from "../agents/agentData";
import { adoptWorktree } from "../agents/chat";
import {
  activity,
  createWorktree,
  inUseAt,
  moveWorktree,
  NO_ACTIVITY,
  removeWorktree,
  renameWorkspace,
} from "../worktrees/api";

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

/** The worktrees a workspace's Close deletes: every one it holds, main's never. */
function closingWorktrees(workspace: Workspace): { path: string; branch: string }[] {
  if (workspace.main || workspace.draft) return [];
  const listed = workspace.worktrees.filter((worktree) => !worktree.main);
  return listed.length > 0 ? listed : [{ path: workspace.path, branch: workspace.branch }];
}

/** "a (/x), b (/y) and c (/z)". */
function listOf(worktrees: { path: string; branch: string }[]): string {
  const parts = worktrees.map((worktree) => `${worktree.branch} (${worktree.path})`);
  return parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * Deletes worktrees, asked about already: git's refusals (uncommitted
 * changes) are asked about once more, together, before forcing. Says how it
 * went in one toast, leaves what was deleted, and refreshes the list.
 * `what` names them in that toast and the second ask.
 */
async function removeAll(
  repo: string,
  worktrees: { path: string; branch: string }[],
  what: string,
  verb: "close" | "remove" = "close",
): Promise<void> {
  const removed: string[] = [];
  const refused: { path: string; branch: string; message: string }[] = [];
  const failed: string[] = [];
  for (const worktree of worktrees) {
    try {
      await removeWorktree(repo, worktree.path);
      removed.push(worktree.path);
    } catch (failure) {
      // Only git saying no is worth forcing; a dropped connection is not.
      if (failure instanceof DaemonError && failure.code === "invalid") {
        refused.push({ ...worktree, message: failure.message });
      } else failed.push(`${worktree.branch}: ${messageOf(failure)}`);
    }
  }
  if (refused.length > 0) {
    const one = refused.length === 1 ? refused[0] : undefined;
    const force = await confirm({
      title: one ? `Delete ${one.branch} anyway?` : `Delete ${refused.length} worktrees anyway?`,
      body: refused.map((worktree) => worktree.message).join(" "),
      confirmLabel: "Delete anyway",
      danger: true,
    });
    if (force) {
      for (const worktree of refused) {
        try {
          await removeWorktree(repo, worktree.path, true);
          removed.push(worktree.path);
        } catch (failure) {
          failed.push(`${worktree.branch}: ${messageOf(failure)}`);
        }
      }
    }
  }
  if (failed.length > 0) {
    const reason = worktrees.length === 1 ? failed[0]?.replace(/^[^:]*: /, "") : failed.join("; ");
    toast(`Could not ${verb} ${what}: ${reason}`);
  } else if (removed.length === 1) toast(`Deleted ${removed[0]}`);
  else if (removed.length > 1) toast(`Deleted ${removed.length} worktrees of ${what}`);
  if (removed.length === 0) return;
  // Straight to the workspace used before it, without waiting for the list.
  for (const path of removed) leaveWorktree(path);
  await refreshWorktrees();
}

/**
 * Closes a workspace: after one confirm that lists them, every worktree it
 * holds is deleted from disk (the branches are kept). The confirm says so
 * when agents or terminals are still running in them. git refuses a folder
 * with uncommitted changes; those are asked about once more, together,
 * before forcing. The main worktree cannot be closed. Closing the selected
 * workspace shows the one used before it (main when there is none): never
 * the welcome screen.
 */
export async function closeWorkspace(workspace: Workspace): Promise<void> {
  const repo = useWorkspace.getState().repo;
  const worktrees = closingWorktrees(workspace);
  if (worktrees.length === 0 || !repo || repo.provisional) return;
  const running = (await Promise.all(worktrees.map((worktree) => stillRunning(worktree.path))))
    .map((said, index) =>
      said && worktrees.length > 1 ? `In ${worktrees[index]?.branch}: ${said}` : said,
    )
    .filter((said): said is string => said !== null)
    .map((said) => `${said[0]?.toUpperCase()}${said.slice(1)}`);
  const sure = await confirm({
    title: `Close ${workspace.name}?`,
    body: `${
      worktrees.length === 1
        ? `This deletes the worktree folder ${worktrees[0]?.path} from disk. The branch is kept.`
        : `This deletes the folders of its ${worktrees.length} worktrees from disk: ${listOf(worktrees)}. The branches are kept.`
    }${running.length > 0 ? ` ${running.join(" ")}` : ""}`,
    confirmLabel: worktrees.length === 1 ? "Close and delete folder" : "Close and delete folders",
    danger: true,
  });
  if (!sure) return;
  await removeAll(repo.id, worktrees, workspace.name);
}

/**
 * Deletes one worktree of a workspace that holds several (its nested row's
 * Remove), after a confirm; the rest of the workspace stays. Asks once more
 * before forcing when git refuses.
 */
export async function removeOneWorktree(worktree: WorkspaceWorktree): Promise<void> {
  const repo = useWorkspace.getState().repo;
  if (worktree.main || !repo || repo.provisional) return;
  const running = await stillRunning(worktree.path);
  const sure = await confirm({
    title: `Remove ${worktree.branch}?`,
    body: `This deletes the worktree folder ${worktree.path} from disk. The branch is kept.${
      running ? ` ${running[0]?.toUpperCase()}${running.slice(1)}` : ""
    }`,
    confirmLabel: "Remove and delete folder",
    danger: true,
  });
  if (!sure) return;
  await removeAll(repo.id, [worktree], worktree.branch, "remove");
}

/**
 * Whether the daemon keeps this workspace as a group (`main:…`, `ws_…`): an
 * older one does not (each worktree is its own, its id the path), and then
 * nothing can be moved, added to or renamed.
 */
export function isGroup(workspace: Pick<Workspace, "id" | "draft">): boolean {
  return !workspace.draft && (workspace.id.startsWith("ws_") || workspace.id.startsWith("main:"));
}

/**
 * Where a workspace goes one step up or down the list, as `placeWorkspace`
 * takes it: the id it then stands before (null: last). Undefined: it is at
 * that end of the pinned ones, or of the rest, and a draft does not move.
 */
export function stepWorkspace(
  workspaces: readonly Workspace[],
  id: string,
  step: 1 | -1,
): string | null | undefined {
  const moved = workspaces.find((workspace) => workspace.id === id);
  if (!moved || moved.draft) return undefined;
  const peers = workspaces.filter(
    (workspace) => !workspace.draft && (workspace.pinned ?? false) === (moved.pinned ?? false),
  );
  const at = peers.indexOf(moved);
  if (step < 0) return peers[at - 1]?.id;
  if (at + 1 >= peers.length) return undefined;
  return peers[at + 2]?.id ?? null;
}

/** What a failed move or rename says: an older daemon does not know either. */
function groupFailure(failure: unknown): string {
  if (failure instanceof DaemonError && failure.code === "not_found" && failure.status === 404) {
    return `${messageOf(failure)} (an older daemon cannot do this)`;
  }
  return messageOf(failure);
}

/**
 * Moves a worktree into another workspace, or with `to: null` into a new
 * workspace of its own. Toasts what went wrong; the list follows.
 */
export async function moveToWorkspace(
  worktree: { path: string; branch: string },
  to: { id: string; name: string } | null,
): Promise<boolean> {
  const repo = useWorkspace.getState().repo;
  if (!repo || repo.provisional) return false;
  try {
    await moveWorktree({ repo: repo.id, path: worktree.path, workspace: to?.id ?? null });
  } catch (failure) {
    toast(`Could not move ${worktree.branch}: ${groupFailure(failure)}`);
    return false;
  }
  await refreshWorktrees();
  return true;
}

/**
 * Names a workspace. Empty, or the title it has from its first worktree's
 * branch typed back: no name of its own, so it shows that title again.
 */
export async function nameWorkspace(workspace: Workspace, typed: string): Promise<void> {
  const name = typed.trim();
  const branch = workspace.worktrees[0]?.branch ?? workspace.branch;
  // The title the row shows anyway is no name either. The branch typed as it
  // is written stays, where the row would otherwise read it as a title.
  const title = workspace.main ? branch : branchTitle(branch);
  const next = name === "" || name === title ? null : name;
  try {
    await renameWorkspace(workspace.id, next);
  } catch (failure) {
    toast(`Could not rename ${workspace.name}: ${groupFailure(failure)}`);
    return;
  }
  await refreshWorktrees();
}

/**
 * Adds a worktree for a branch to a workspace (its "Add worktree"), and makes
 * it the current one once the daemon lists it. Rejects with the daemon's
 * message when the worktree cannot be made.
 */
export async function addWorktree(workspace: Workspace, typed: string): Promise<void> {
  const repo = useWorkspace.getState().repo;
  const branch = branchName(typed);
  if (!repo || repo.provisional || branch === "" || !isGroup(workspace)) return;
  const created = await createWorktree({ repo: repo.id, branch, workspace: workspace.id });
  if (!(await worktreeListed(created.path))) {
    throw new Error(
      `${branch} was created at ${created.path}, but the daemon does not list it yet.`,
    );
  }
  selectWorktree(created.path);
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
