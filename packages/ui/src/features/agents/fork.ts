/**
 * Copying a chat: the whole of it (`/fork`), or up to one of the person's
 * messages (`/rewind`). Both make a new chat on the daemon; the old one stays
 * in the history as it was. The view does the rest: a fork opens in a tab of
 * its own, a rewind takes the old chat's place in its tab.
 *
 *     const rows = rewindPoints(session, items);      // newest first
 *     const copy = await copyChat(session, workspace, rows[0]?.id);
 */
import { draftBecame, useWorkspace, type Workspace } from "../../app/workspace/store";
import { useAgentData } from "./agentData";
import {
  adoptWorktree,
  type ChatForkedFrom,
  type ChatItem,
  type ChatSession,
  forkChat,
  type UserItem,
} from "./chat";

/** Said wherever a rewind is chosen: only the conversation goes back. */
export const FILES_STAY = "Files in the worktree stay as they are now.";

/** The number in an item's id (`i12`); items are numbered in order. */
const numberOf = (id: string) => Number.parseInt(id.slice(1), 10);

/** True if the chat can be rewound to its `user` item `id`. */
export function canRewindTo(session: ChatSession | null, id: string): boolean {
  const from = session?.can_fork ? session.rewindable_from : undefined;
  return from !== undefined && numberOf(id) >= numberOf(from);
}

/** The person's messages the chat can be rewound to, newest first. */
export function rewindPoints(session: ChatSession | null, items: readonly ChatItem[]): UserItem[] {
  return items
    .filter((item): item is UserItem => item.type === "user" && canRewindTo(session, item.id))
    .reverse();
}

/** What a copy says of itself, where its row or tab is pointed at. */
export function copyOf(from: ChatForkedFrom): string {
  const title = from.title.trim() || "Untitled";
  return from.rewound ? `Rewound from "${title}"` : `Copy of "${title}"`;
}

/**
 * Makes the copy and puts it in the lists, so that a tab can be bound to it
 * at once. In a workspace that has no worktree yet the copy is one of that
 * workspace's chats, as its source is.
 */
export async function copyChat(
  chat: Pick<ChatSession, "id">,
  workspace: Pick<Workspace, "id" | "draft">,
  beforeItem?: string,
): Promise<ChatSession> {
  let copy = await forkChat(chat.id, beforeItem);
  if (workspace.draft) {
    const became = draftBecame(workspace.id);
    if (became === undefined) useWorkspace.getState().noteDraftChat(workspace.id, copy.id);
    // The workspace got its worktree meanwhile: the copy works there too.
    else copy = await adoptWorktree(copy.id, became).catch(() => copy);
  }
  useAgentData.getState().noteChat(copy);
  return copy;
}
