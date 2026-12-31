/**
 * Brings an agent's tab to the front in a workspace, and says which tabs show
 * an agent. An agent has one home workspace (`agentsOf`,
 * app/workspace/store.ts): the worktree it made for itself once it has moved
 * there, and never a worktree it only created.
 */
import { activeTab, findTab, type Pane, type Tab } from "../../app/workspace/model";
import { agentsOf, tabWorkspace, useWorkspace } from "../../app/workspace/store";
import { useAgentData } from "./agentData";
import { knownChats } from "./chat";
import { moveDraft } from "./drafts";

/** Keys of "New agent tab". The first is the one buttons show. */
export const NEW_AGENT_SHORTCUT = ["Mod+N", "Ctrl+N"];

/**
 * Opens a new agent tab for the selected workspace, in `paneId` or else the
 * focused pane: always another tab, whatever agent tabs are open. The tab is
 * pinned to the workspace (`ws`), which is what makes it start as an empty
 * conversation: it never takes up a chat another tab shows or an older one
 * (`chatForTab`, AgentView.tsx).
 */
export function newAgentTab(paneId?: string): void {
  const state = useWorkspace.getState();
  state.openTab("agent", {
    ws: state.workspaceId,
    fresh: true,
    ...(paneId ? { paneId } : {}),
  });
}

export interface ShownAgent {
  /** The chat's or the agent session's id. */
  id: string;
  /** "chat": a conversation. "terminal": the agent's own program in a terminal. */
  kind: "chat" | "terminal";
  /** Provider id, to give a terminal agent's tab the right harness. */
  provider?: string;
}

/** The agent tabs bound to this chat or terminal agent (`tab.ref`), with their panes. */
export function agentTabs(agentId: string): { pane: Pane; tab: Tab }[] {
  if (agentId === "") return [];
  return useWorkspace
    .getState()
    .panes.flatMap((pane) =>
      pane.tabs
        .filter((tab) => tab.kind === "agent" && tab.ref === agentId)
        .map((tab) => ({ pane, tab })),
    );
}

/** A tab bound to this agent is the one in front in its pane: the person can see it. */
export function agentInFront(agentId: string): boolean {
  return agentTabs(agentId).some(({ pane, tab }) => activeTab(pane)?.id === tab.id);
}

/**
 * The window is about to follow an agent from one workspace into another:
 * what was typed for it in the tabs that follow the selection goes along. (A
 * tab pinned to a workspace takes its own along when it is pinned to the new
 * one: `useTabAgent`, AgentView.tsx.)
 */
export function takeTypedAlong(agentId: string, from: string, to: string): void {
  for (const { tab } of agentTabs(agentId)) {
    if (typeof tab.ws !== "string") moveDraft(tab.id, from, to);
  }
}

/**
 * Brings the tab of a chat or a terminal agent to the front. Both are bound
 * to their tab by `tab.ref`:
 *
 * - the tab that has it and shows `workspaceId`;
 * - else the tab that has it and is pinned to another workspace: that
 *   workspace is selected with it, since the agent is already on screen there
 *   and a second tab would show it twice;
 * - else an agent tab of the workspace with nothing of this workspace to
 *   show, which is bound to it;
 * - else a new tab, bound to it.
 *
 * Nothing is bound in a workspace that is not the agent's home: a tab there
 * would let go of it at once.
 */
export function showAgentTab(workspaceId: string, agent: ShownAgent): void {
  const state = useWorkspace.getState();
  const workspace = state.workspaces.find((candidate) => candidate.id === workspaceId);
  const path = workspace?.path;
  const data = useAgentData.getState();
  // The agent views' own list is only kept while one of them is mounted.
  const chats = data.chats ?? knownChats() ?? [];
  const sessions = data.sessions ?? [];
  const ofWorkspace = (tab: Tab) =>
    tab.kind === "agent" && tabWorkspace(state, tab)?.id === workspaceId;
  /** The tab has no agent, or one that belongs to another workspace or has ended. */
  const free = (tab: Tab) => {
    if (!tab.ref) return true;
    if (workspace === undefined) return false;
    const chat = chats.find((candidate) => candidate.id === tab.ref);
    const session = sessions.find((candidate) => candidate.id === tab.ref);
    if (!chat && !session) return false;
    const own = agentsOf(workspace, {
      chats: chat ? [chat] : [],
      sessions: session?.status === "running" ? [session] : [],
    });
    return own.chats.length === 0 && own.sessions.length === 0;
  };
  const has = (tab: Tab) => tab.kind === "agent" && tab.ref === agent.id;
  /** The agent, when the lists have it, is one of this workspace's. Not listed: taken on trust. */
  const belongs = () => {
    if (workspace === undefined) return false;
    const chat = chats.find((candidate) => candidate.id === agent.id);
    const session = sessions.find((candidate) => candidate.id === agent.id);
    if (!chat && !session) return true;
    const own = agentsOf(workspace, {
      chats: chat ? [chat] : [],
      sessions: session ? [session] : [],
    });
    return own.chats.length + own.sessions.length > 0;
  };
  // Asked to show an agent where it does not live (it made this worktree and
  // stayed at home): no tab here is bound to it. The workspace is on screen.
  if (!belongs()) return;

  const here = findTab(state, (tab) => has(tab) && ofWorkspace(tab));
  if (here) {
    state.activateTab(here.pane.id, here.tab.id);
    return;
  }
  const elsewhere = findTab(state, has);
  if (elsewhere) {
    const own = tabWorkspace(state, elsewhere.tab);
    if (own && own.id !== state.workspaceId) state.selectWorkspace(own.id);
    useWorkspace.getState().activateTab(elsewhere.pane.id, elsewhere.tab.id);
    return;
  }
  let hit = findTab(state, (tab) => ofWorkspace(tab) && free(tab));
  if (hit) {
    // Shown an agent: no longer the empty chat that was asked for.
    if (path !== undefined) data.setFresh(hit.tab.id, path, false);
    state.updateTab(hit.tab.id, { ref: agent.id });
    state.activateTab(hit.pane.id, hit.tab.id);
  } else {
    state.openTab("agent", { ws: workspaceId, fresh: true, ref: agent.id });
    hit = findTab(useWorkspace.getState(), has);
  }
  // A terminal agent's tab has its harness from the start, before the list
  // of terminal agents (which says so too) has come.
  if (hit && agent.kind === "terminal" && agent.provider) {
    const { picked } = useAgentData.getState();
    if (picked[hit.tab.id] !== agent.provider) {
      useAgentData.setState({ picked: { ...picked, [hit.tab.id]: agent.provider } });
    }
  }
}
