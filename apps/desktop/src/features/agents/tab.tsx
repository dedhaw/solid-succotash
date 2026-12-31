/**
 * The "agent" tab kind: a chat with a harness in one workspace (AgentView).
 * The tab shows the harness and its status, never the branch, and carries
 * the button that opens the model menu. See docs/ui-shell.md.
 */
import { ChevronDown } from "lucide-react";
import { SparkIcon } from "../../app/icons/ws";
import { findTab } from "../../app/workspace/model";
import { tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabLabelProps } from "../tabs";
import { AgentView } from "./AgentView";
import { harnessFor, providerName, useAgentData } from "./agentData";

/**
 * The harness a tab talks to, with its status dot. No control inside, so it
 * can sit in a button: the sidebar's Agents rows show exactly this.
 */
export function AgentName({ tab }: Pick<TabLabelProps, "tab">) {
  const fallback = useWorkspace((state) => tabWorkspace(state, tab)?.harness);
  const chat = useAgentData((state) =>
    tab.ref ? state.chats?.find((candidate) => candidate.id === tab.ref) : undefined,
  );
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const picked = useAgentData((state) => state.picked);
  const id = chat?.provider ?? harnessFor(tab.id, { providers, models, picked }, fallback);
  const status =
    chat?.status === "working" || chat?.status === "needs"
      ? chat.status
      : chat?.status === "done" || chat?.status === "failed"
        ? "done"
        : "idle";
  return (
    <>
      <span className="st-tab-icon">
        <span className="st-dot" data-status={status} />
      </span>
      {/* A name the user typed wins over the harness's. */}
      <span className="st-tab-title">{tab.name ?? providerName(providers, id)}</span>
    </>
  );
}

/** The harness in the tab, with its status dot and, on the tab in front, the model menu's button. */
function AgentLabel({ tab, active }: TabLabelProps) {
  return (
    <>
      <AgentName tab={tab} />
      <ModelButton tab={tab} active={active} />
    </>
  );
}

/** Opens the model menu of the tab in front. */
function ModelButton({ tab, active }: TabLabelProps) {
  const open = useAgentData((state) => state.menu === tab.id);
  if (!active) return null;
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
        useAgentData.getState().toggleMenu(tab.id);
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
