/**
 * Closing an agent tab stops its chat's agent, as `/clear` does for the chat
 * a tab leaves: unless it is in the middle of a turn, which it finishes, or
 * another tab still shows the chat. The chat stays in the history and can be
 * continued. One whose agent is asleep ends too: it leaves the list of
 * current agents. A tab is open while any stage holds it, so selecting another
 * workspace stops nothing, nor does switching repository.
 */
import type { Tab } from "../../app/workspace/model";
import { everyTab, onTabsDropped, useWorkspace } from "../../app/workspace/store";
import { knownChats, stopChat } from "./chat";
import { chatAlive } from "./housekeeping";
import { stopListing } from "./leftChats";

function chatRefs(tabs: Tab[]): Set<string> {
  const refs = new Set<string>();
  for (const tab of tabs) if (tab.kind === "agent" && tab.ref !== undefined) refs.add(tab.ref);
  return refs;
}

function stopClosed(before: Tab[]): void {
  const open = chatRefs(everyTab(useWorkspace.getState()));
  for (const ref of chatRefs(before)) {
    if (open.has(ref)) continue;
    stopListing(ref);
    // Not a chat (a terminal agent goes on in its terminal), or already ended.
    const chat = knownChats()?.find((candidate) => candidate.id === ref);
    if (!chat || !chatAlive(chat)) continue;
    const midTurn =
      chat.status === "working" ||
      chat.status === "needs" ||
      chat.still_working === true ||
      (chat.pending?.length ?? 0) > 0;
    if (!midTurn) stopChat(chat.id).catch(() => {});
  }
}

export function watchClosedAgentTabs(): () => void {
  const stopDropped = onTabsDropped(stopClosed);
  const stopStore = useWorkspace.subscribe((state, previous) => {
    if (state.panes === previous.panes && state.parked === previous.parked) return;
    if (state.repo !== previous.repo) return;
    stopClosed(everyTab(previous));
  });
  return () => {
    stopDropped();
    stopStore();
  };
}
