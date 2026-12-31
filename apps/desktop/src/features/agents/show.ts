/**
 * Brings an agent's tab to the front in a workspace. An agent belongs in the
 * workspace it started in and in every workspace it created.
 */
import { findTab, type Tab } from "../../app/workspace/model";
import { tabWorkspace, useWorkspace, worksIn } from "../../app/workspace/store";
import { useAgentData } from "./agentData";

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

/**
 * A chat: the tab that has it, else an agent tab of the workspace that has no
 * chat of this workspace to show, else a new tab; either is bound to the chat.
 * A terminal agent has no chat: an agent tab of the workspace without one,
 * else a new tab, set to the agent's harness.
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
  const path = state.workspaces.find((workspace) => workspace.id === workspaceId)?.path;
  const chats = useAgentData.getState().chats ?? [];
  const ofWorkspace = (tab: Tab) =>
    tab.kind === "agent" && tabWorkspace(state, tab)?.id === workspaceId;
  /** The tab has no chat, or one that belongs to another workspace. */
  const free = (tab: Tab) => {
    if (!tab.ref) return true;
    const bound = chats.find((chat) => chat.id === tab.ref);
    return bound !== undefined && path !== undefined && !worksIn(bound, path);
  };

  if (agent.kind === "chat") {
    const hit =
      findTab(state, (tab) => tab.kind === "agent" && tab.ref === agent.id) ??
      findTab(state, (tab) => ofWorkspace(tab) && free(tab));
    if (!hit) {
      state.openTab("agent", { ws: workspaceId, fresh: true, ref: agent.id });
      return;
    }
    if (hit.tab.ref !== agent.id) state.updateTab(hit.tab.id, { ref: agent.id });
    state.activateTab(hit.pane.id, hit.tab.id);
    return;
  }

  let hit = findTab(state, (tab) => ofWorkspace(tab) && !tab.ref);
  if (hit) state.activateTab(hit.pane.id, hit.tab.id);
  else {
    state.openTab("agent", { ws: workspaceId, fresh: true });
    const now = useWorkspace.getState();
    hit = findTab(now, (tab) => tab.kind === "agent" && tab.ws === workspaceId && !tab.ref);
  }
  // Its terminal shows in a tab whose harness is the agent's.
  if (hit && agent.provider) {
    const { picked } = useAgentData.getState();
    // Its model is its session's own, which the view shows while it runs.
    if (picked[hit.tab.id] !== agent.provider) {
      useAgentData.setState({ picked: { ...picked, [hit.tab.id]: agent.provider } });
    }
  }
}
