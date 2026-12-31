/**
 * "Go to the next agent that needs you": first the chats that wait for an
 * answer and the terminal agents that say they do, then the ones that finished and nobody has looked at, round and
 * round, in every repository that is open in this window.
 */
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import {
  describeWorktree,
  draftOfChat,
  isWorkspace,
  samePath,
  useWorkspace,
} from "../../app/workspace/store";
import type { ChatSession } from "../agents/chat";
import type { Session } from "../agents/types";
import { goToAgent } from "./AttentionList";
import { type AttentionItem, attentionItems, finishedItems, useAttention } from "./store";

/** What was gone to in this round, by `AttentionItem.key`: a new request of the same chat is new. */
const visited = new Set<string>();

/** One item an agent, the most pressing first. */
function inOrder(chats: ChatSession[], sessions: Session[]): AttentionItem[] {
  const seen = new Set<string>();
  return [...attentionItems(chats, sessions), ...finishedItems(chats)].filter(
    (item) => !seen.has(item.sessionId) && seen.add(item.sessionId),
  );
}

/** The chat has a workspace to show it in, in a repository that is open here. */
function reachable(item: AttentionItem): boolean {
  const repo = describeWorktree(item.home)?.repo.path;
  const { openRepos } = useWorkspace.getState();
  if (repo === undefined || !openRepos.some((path) => samePath(path, repo))) return false;
  return isWorkspace(item.home) || draftOfChat(item.sessionId) !== undefined;
}

/** Shows the next agent that needs the person. Says so when there is none. */
export function goToNextAgent(): void {
  const { chats, sessions } = useAttention.getState();
  const items = inOrder(chats, sessions).filter(reachable);
  const covered = useShell.getState().settings !== null;
  const front = covered ? undefined : focusedTab(useWorkspace.getState());
  const here = front?.kind === "agent" ? front.ref : undefined;
  const others = items.filter((item) => {
    if (item.sessionId !== here) return true;
    // On screen already: its turn in this round is over.
    visited.add(item.key);
    return false;
  });
  if (others.length === 0) {
    toast(items.length > 0 ? "No other agent needs you." : "No agent needs you.");
    return;
  }
  let next = others.find((item) => !visited.has(item.key));
  if (!next) {
    visited.clear();
    next = others[0] as AttentionItem;
  }
  visited.add(next.key);
  // The agent is behind Settings.
  useShell.getState().closeSettings();
  goToAgent(next);
}

/** Tests only. */
export function resetNextAgent(): void {
  visited.clear();
}
