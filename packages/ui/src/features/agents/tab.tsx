/**
 * The "agent" tab kind: a chat with a harness in one workspace (AgentView).
 * The tab shows the harness, its status and the chat's title, never the
 * branch, and carries the button that opens the model menu. See
 * docs/ui-shell.md.
 */
import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { SparkIcon } from "../../app/icons/ws";
import { findTab } from "../../app/workspace/model";
import { tabHome, tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabLabelProps } from "../tabs";
import { AgentLogo } from "./AgentLogo";
import { AgentView } from "./AgentView";
import { harnessFor, modelFor, providerName, useAgentData } from "./agentData";
import { chatTitle } from "./history";
import { pullStepText } from "./pullStep";
import { runningModel } from "./runningModel";
import { sessionState } from "./types";

/**
 * The harness a tab talks to, with its status dot and mark, then the title of
 * its chat, which tells two tabs of one harness apart. The title is the first to
 * give way in a narrow strip (`.ag-tab-chat`); pointing at the label says it
 * in full. No control inside, so it can sit in a button: the sidebar's Agents
 * rows show exactly this. A tab in the strip adds the model the agent is on
 * and what opens the model menu (`menu`), both right after the harness.
 */
export function AgentName({
  tab,
  worktree,
  menu,
}: Pick<TabLabelProps, "tab" | "worktree"> & { menu?: ReactNode }) {
  const fallback = useWorkspace((state) => tabWorkspace(state, tab)?.harness);
  const chat = useAgentData((state) =>
    tab.ref ? state.chats?.find((candidate) => candidate.id === tab.ref) : undefined,
  );
  /** The terminal agent the tab is bound to instead, while it runs. */
  const terminal = useAgentData((state) =>
    tab.ref
      ? state.sessions?.find(
          (candidate) => candidate.id === tab.ref && candidate.status === "running",
        )
      : undefined,
  );
  /**
   * A tab opened for one workspace goes on showing it when another is
   * selected: it then says which, so its chat does not read as the selected
   * workspace's.
   */
  const elsewhere = useWorkspace((state) => {
    if (!tab.ws) return undefined;
    const own = tabWorkspace(state, tab);
    // Measured against the workspace whose stage the tab is in: the selected
    // one for a tab on screen.
    const home = tabHome(state, tab.id) ?? state.workspaceId;
    return own && own.id !== home ? own.name : undefined;
  });
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const picked = useAgentData((state) => state.picked);
  const pickedModel = useAgentData((state) => state.pickedModel);
  const id =
    chat?.provider ??
    terminal?.provider ??
    harnessFor(tab.id, { providers, models, picked }, fallback);
  const state = chat?.status ?? (terminal ? sessionState(terminal) : "idle");
  // After the turn a sub-agent goes on, or the agent is not done with a pull request.
  const goesOn =
    (chat?.still_working === true || chat?.pull_step !== undefined) && state !== "needs";
  const status = goesOn ? "working" : state === "failed" ? "done" : state;
  const name = providerName(providers, id);
  const title = chatTitle(chat, name);
  const shown = tab.name ?? name;
  const asked = chat
    ? (chat.requested_model ?? null)
    : terminal
      ? (terminal.model ?? null)
      : modelFor(tab.id, id, { models, picked, pickedModel });
  const model = runningModel(models, id, chat, asked);
  /** All of it, for whatever part of the label is cut short. */
  const lines = [title ? `${shown}: ${title}` : shown];
  if (chat?.pull_step && state !== "needs") lines.push(pullStepText(chat.pull_step));
  if (menu) lines.push(`Model: ${model}`);
  if (worktree) lines.push(`Worktree: ${worktree}`);
  const full = lines.join("\n");
  return (
    <>
      <span className="st-tab-icon">
        <span className="st-dot" data-status={status} data-unseen={chat?.unseen || undefined} />
        {chat?.unseen ? <span className="sr-only">Finished, not looked at yet: </span> : null}
      </span>
      <AgentLogo name={name} />
      {/* A name the user typed wins over the harness's. */}
      <span className="st-tab-title" data-named={tab.name ? "" : undefined} title={full}>
        {shown}
      </span>
      {menu ? (
        <span className="ag-tab-model" title={full}>
          {model}
        </span>
      ) : null}
      {menu}
      {title ? (
        <span className="ag-tab-chat" title={full}>
          {title}
        </span>
      ) : null}
      {elsewhere ? (
        <span className="ag-tab-ws" title={`This tab stays in ${elsewhere}`}>
          {elsewhere}
        </span>
      ) : null}
    </>
  );
}

/** The harness in the tab and, on the tab in front, its model and the model menu's button. */
function AgentLabel({ tab, active, worktree }: TabLabelProps) {
  return (
    <AgentName
      tab={tab}
      worktree={worktree}
      menu={active ? <ModelButton tab={tab} /> : undefined}
    />
  );
}

/** Opens the model menu of the tab in front. */
function ModelButton({ tab }: Pick<TabLabelProps, "tab">) {
  // Opened from the selector on the text bar, the menu is that one's.
  const open = useAgentData((state) => state.menu === tab.id && state.menuFrom === "tab");
  return (
    <button
      type="button"
      className={open ? "st-tab-btn ag-tab-chev st-open" : "st-tab-btn ag-tab-chev"}
      aria-label="Change model"
      aria-haspopup="menu"
      aria-expanded={open}
      data-ag-menu={tab.id}
      // The tab around it is a control too: a press here is not a press on the tab.
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        const workspace = useWorkspace.getState();
        const pane = findTab(workspace, (other) => other.id === tab.id)?.pane;
        if (pane) workspace.focusPane(pane.id);
        useAgentData.getState().toggleMenu(tab.id, "tab");
      }}
    >
      <ChevronDown size={12} aria-hidden="true" />
    </button>
  );
}

const tab: TabKindDef = {
  kind: "agent",
  feature: "agents",
  label: "Agent",
  Icon: SparkIcon,
  View: AgentView,
  Label: AgentLabel,
};

export default tab;
