/**
 * The "agent" tab kind: a chat with a harness in one workspace (AgentView).
 * The tab shows the harness's mark, the model, the agent's status and the
 * chat's title, never the branch, and carries the button that opens the model
 * menu. See docs/ui-shell.md.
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
 * The agent a tab talks to: its status dot, the harness's mark and the model
 * it is on, then the title of its chat, which tells two tabs on one model
 * apart. The harness's name is not written out: the mark stands for it, and
 * it is said to a screen reader and in the tooltip. The title is the first to
 * give way in a narrow strip (`.ag-tab-chat`); pointing at the label says it
 * in full. No control inside, so it can sit in a button: the sidebar's Agents
 * rows show exactly this. The tab in front adds what opens the model menu
 * (`menu`), right after the model.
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
  const asked = chat
    ? (chat.requested_model ?? null)
    : terminal
      ? (terminal.model ?? null)
      : modelFor(tab.id, id, { models, picked, pickedModel });
  const model = runningModel(models, id, chat, asked);
  /** All of it, for whatever part of the label is cut short. */
  const first = tab.name ?? name;
  const lines = [title ? `${first}: ${title}` : first];
  // A name the user typed took the harness's place in the first line.
  if (tab.name) lines.push(`Agent: ${name}`);
  if (chat?.pull_step && state !== "needs") lines.push(pullStepText(chat.pull_step));
  lines.push(`Model: ${model}`);
  if (worktree) lines.push(`Worktree: ${worktree}`);
  const full = lines.join("\n");
  return (
    <>
      <span className="st-tab-icon">
        <span className="st-dot" data-status={status} data-unseen={chat?.unseen || undefined} />
        {chat?.unseen ? <span className="sr-only">Finished, not looked at yet: </span> : null}
      </span>
      {/* The mark stands for the harness; its name is for a screen reader and the tooltip. */}
      <span className="ag-tab-mark" title={full}>
        <AgentLogo name={name} />
        <span className="sr-only">{`${name}, `}</span>
      </span>
      {/* A name the user typed comes first, and is the tab's title. */}
      {tab.name ? (
        <span className="st-tab-title" data-named="" title={full}>
          {tab.name}
        </span>
      ) : null}
      <span className="ag-tab-model" title={full}>
        {model}
      </span>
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

/** The agent in the tab and, on the tab in front, the model menu's button. */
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
