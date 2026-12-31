/**
 * Brings an agent's tab to the front in a workspace. An agent has one home
 * workspace (`agentsOf`, app/workspace/store.ts): the worktrees it created
 * do not list it.
 */
import { findTab, type Tab } from "../../app/workspace/model";
import {
  agentsOf,
  findTabAnywhere,
  showTab,
  tabWorkspace,
  useWorkspace,
} from "../../app/workspace/store";
import { useAgentData } from "./agentData";
import { knownChats } from "./chat";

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

/**
 * Opens a chat of a workspace in a new tab beside the one that asks: in
 * `paneId`, always another tab, bound to the chat from the start.
 */
export function showChatBeside(workspaceId: string, chatId: string, paneId: string): void {
  useWorkspace.getState().openTab("agent", { ws: workspaceId, fresh: true, ref: chatId, paneId });
}

export interface ShownAgent {
  /** The chat's or the agent session's id. */
  id: string;
  /** "chat": a conversation. "terminal": the agent's own program in a terminal. */
  kind: "chat" | "terminal";
  /** Provider id, to give a terminal agent's tab the right harness. */
  provider?: string;
}

/**
 * Brings the tab of a chat or a terminal agent to the front. Both are bound
 * to their tab by `tab.ref`:
 *
 * - the tab that has it and shows `workspaceId`;
 * - else the tab that has it and is pinned to another workspace: the
 *   workspace whose stage holds that tab is selected with it, since the agent
 *   is already open there and a second tab would show it twice;
 * - else an agent tab of the workspace with nothing of this workspace to
 *   show, which is bound to it;
 * - else a new tab, bound to it.
 *
 * Nothing is bound in a workspace that is not the agent's home: a tab there
 * would let go of it at once.
 */
export function showAgentTab(workspaceId: string, agent: ShownAgent): void {
  // Each workspace has its own stage: the tab is looked for, and opened, in that one.
  const before = useWorkspace.getState();
  if (
    before.workspaceId !== workspaceId &&
    before.workspaces.some((workspace) => workspace.id === workspaceId)
  ) {
    before.selectWorkspace(workspaceId);
  }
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

  // On this workspace's stage first, then in any other (a tab pinned to this
  // workspace can be open in another workspace's stage).
  const here =
    findTab(state, (tab) => has(tab) && ofWorkspace(tab)) ??
    findTabAnywhere(state, (tab) => has(tab) && ofWorkspace(tab));
  if (here) {
    showTab(here.tab.id);
    return;
  }
  // A tab pinned to another workspace has the agent: it shows there, in the
  // workspace whose stage holds the tab. A tab that follows its own stage's
  // workspace does not count: the agent is no longer that workspace's.
  const elsewhere = findTabAnywhere(state, (tab) => has(tab) && typeof tab.ws === "string");
  if (elsewhere) {
    showTab(elsewhere.tab.id);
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
