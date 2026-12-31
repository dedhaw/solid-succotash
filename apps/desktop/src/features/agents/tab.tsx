/**
 * The "agent" tab kind. Placeholder: the view is the old sidebar's Agents
 * panel (start an agent, list sessions) in a column; the chat, the text bar
 * and the status pills come with the agent pull request, which replaces this
 * file. See docs/ui-shell.md.
 */
import { Bot } from "lucide-react";
import { tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabLabelProps } from "../tabs";
import { AgentsPanel } from "./AgentsPanel";

/** The harness running in the tab's workspace, with its status dot. */
function AgentLabel({ tab }: TabLabelProps) {
  const workspace = useWorkspace((state) => tabWorkspace(state, tab));
  return (
    <>
      <span className="st-dot" data-status={workspace?.status ?? "idle"} aria-hidden="true" />
      <span className="st-tab-title">{workspace?.harness ?? "Agent"}</span>
    </>
  );
}

function AgentView() {
  return (
    <div className="ag-placeholder">
      <AgentsPanel />
    </div>
  );
}

const tab: TabKindDef = {
  kind: "agent",
  feature: "agents",
  label: "Agent",
  Icon: Bot,
  View: AgentView,
  Label: AgentLabel,
};

export default tab;
