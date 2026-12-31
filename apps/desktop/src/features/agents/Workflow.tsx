/**
 * A workflow of the agent's: its row in the transcript, and its own view with
 * every phase and agent. The view takes the place of the chat, as a
 * sub-agent's does.
 */
import { memo, type ReactNode, useRef, useState } from "react";
import type { WorkflowAgent, WorkflowItem } from "./chat";
import { AgentPreviews, Figures, StateWord } from "./SwarmParts";
import { agentName, countsText, type PhaseGroup, phaseGroups, workflowText } from "./swarm";
import { rowClass } from "./ToolRows";
import { useTrayExclusion } from "./useTrayExclusion";
import { WorkflowAgentView } from "./WorkflowTranscript";
import "./swarm.css";

/** "Workflow tiny-swarm · Read · 1 of 3 finished". A button when it can be shown. */
export const WorkflowRow = memo(function WorkflowRow({
  item,
  fresh,
  onAgent,
}: {
  item: WorkflowItem;
  fresh: boolean;
  onAgent?: ((id: string) => void) | undefined;
}) {
  const running = item.status === "running";
  const said = (
    <>
      <span className="ag-verb">Workflow</span>
      <span className="ag-what">{item.name}</span>
      <span className="ag-note ag-flow-note">{workflowText(item)}</span>
    </>
  );
  return (
    <div
      className={rowClass("ag-tool ag-agent", fresh, running && "ag-behind")}
      data-status={item.status}
      title={item.description ?? undefined}
    >
      <span className="ag-dot" />
      {onAgent ? (
        <button
          type="button"
          className="ag-agent-open"
          aria-label={`Show workflow ${item.name}`}
          onClick={() => onAgent(item.id)}
        >
          {said}
          <span className="ag-go" aria-hidden="true" />
        </button>
      ) : (
        said
      )}
    </div>
  );
});

const PHASE_WORDS: Record<PhaseGroup["state"], string> = {
  pending: "Not started",
  skipped: "Not reached",
  running: "",
  done: "",
  failed: "",
  stopped: "",
};

export function WorkflowView({
  item,
  head,
  chatId,
  harness,
  root,
  visible,
  paneId,
}: {
  item: WorkflowItem;
  head?: ReactNode;
  chatId: string;
  harness: string;
  root: string | null;
  visible: boolean;
  paneId?: string | undefined;
}) {
  /** The `index` of the agent whose transcript is on show. */
  const [shown, setShown] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // The phases level with the Environment tray end to its left, as a chat's rows do.
  useTrayExclusion(scroller);
  const agent = item.agents.find((one) => one.index === shown);
  const groups = phaseGroups(item);
  const running = item.status === "running";
  return (
    <>
      <div
        ref={scroller}
        className="ag-scroll ag-layer-in"
        data-covered={agent ? "true" : undefined}
      >
        <section className="ag-chat" aria-label={`Workflow ${item.name}`}>
          {head}
          <div className="wf-sum">
            {item.description ? <p className="wf-what">{item.description}</p> : null}
            <Figures item={item} running={running} />
          </div>
          {item.error ? (
            <div className="ag-msg ag-error" role="alert">
              {item.error}
            </div>
          ) : null}
          {item.agents.length === 0 && running ? <p className="wf-none">No agents yet</p> : null}
          {groups.map((group) => (
            <section
              key={group.phase?.index ?? "none"}
              className="wf-phase"
              data-state={group.state}
              aria-label={group.phase?.title ?? "Agents"}
            >
              <h3 className="wf-phase-head">
                <span className="sw-dot" data-state={group.state} aria-hidden="true" />
                <span className="wf-phase-name">{group.phase?.title ?? "Agents"}</span>
                <span className="wf-phase-how">
                  {PHASE_WORDS[group.state] || countsText(group.counts)}
                </span>
              </h3>
              {group.agents.map((agent) => (
                <AgentCard key={agent.index} agent={agent} onOpen={setShown} />
              ))}
            </section>
          ))}
          {item.agents_omitted ? (
            <p className="wf-none">{item.agents_omitted} more not shown</p>
          ) : null}
        </section>
      </div>
      {agent ? (
        <WorkflowAgentView
          key={agent.index}
          chatId={chatId}
          flow={item}
          agent={agent}
          harness={harness}
          root={root}
          visible={visible}
          paneId={paneId}
          onBack={() => setShown(null)}
        />
      ) : null}
    </>
  );
}

const AgentCard = memo(function AgentCard({
  agent,
  onOpen,
}: {
  agent: WorkflowAgent;
  onOpen: (index: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const name = agentName(agent);
  const running = agent.status === "running";
  const now = [agent.tool, agent.activity].filter(Boolean).join(" ");
  const opens = Boolean(agent.prompt || agent.result || agent.error || agent.model || agent.id);
  return (
    <div className="wf-agent">
      <button
        type="button"
        className="sw-row"
        data-state={agent.status}
        aria-expanded={opens ? open : undefined}
        aria-label={`${name}, ${agent.status}`}
        disabled={!opens}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="sw-dot" data-state={agent.status} aria-hidden="true" />
        <span className="sw-name">{name}</span>
        <StateWord state={agent.status} />
        <span className="sw-now">{agent.error ?? now}</span>
        <Figures item={agent} running={running} />
      </button>
      {open ? (
        <>
          <AgentPreviews agent={agent} />
          {agent.id && agent.status !== "waiting" ? (
            <button type="button" className="wf-open" onClick={() => onOpen(agent.index)}>
              Open transcript
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
});
