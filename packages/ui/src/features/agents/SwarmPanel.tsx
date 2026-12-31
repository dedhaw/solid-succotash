/**
 * What the agent has at work, over the text bar: each sub-agent and workflow
 * with what it does now. It stays there while the chat scrolls and after the
 * turn has ended, as background agents go on. Once all of it is over it folds
 * to one line, which goes with the reader's next message.
 *
 *     <SwarmPanel chatId={session.id} items={transcript.items} />
 */
import { ChevronDown } from "lucide-react";
import { memo, useCallback, useId, useMemo, useState } from "react";
import type { ChatItem, SubagentItem, WorkflowItem } from "./chat";
import { Figures, StateWord } from "./SwarmParts";
import { closeSubagent, showSubagent, useSubagentView } from "./subagent";
import {
  agentsText,
  countsText,
  type SwarmEntry,
  subagentState,
  swarmOf,
  workflowText,
} from "./swarm";
import "./swarm.css";

/** With more lines than this, those that are done fold into one. */
const MANY = 6;

export interface SwarmPanelProps {
  chatId: string;
  /** The whole transcript. */
  items: readonly ChatItem[];
}

export function SwarmPanel({ chatId, items }: SwarmPanelProps) {
  /** What is on show in place of the chat. A second click on its line goes back. */
  const shown = useSubagentView((state) => state.open[chatId]);
  const onShow = useCallback(
    (id: string) => {
      if (useSubagentView.getState().open[chatId] === id) closeSubagent(chatId);
      else showSubagent(chatId, id);
    },
    [chatId],
  );
  const swarm = useMemo(() => swarmOf(items), [items]);
  /** What the reader chose, for as long as the swarm is as it was then: at work, or over. */
  const [chosen, setChosen] = useState<{ active: boolean; open: boolean } | null>(null);
  const [all, setAll] = useState(false);
  const list = useId();
  if (!swarm) return null;

  const { entries, counts, active } = swarm;
  const open = chosen?.active === active ? chosen.open : active;
  const isDone = (entry: SwarmEntry) => entry.item.status === "done" && entry.item.id !== shown;
  const done = active && entries.length > MANY && !all ? entries.filter(isDone) : [];
  const lines = done.length > 1 ? entries.filter((entry) => !isDone(entry)) : entries;
  // Only workflows that have started no agent: there is nothing to count.
  const none = active ? "Workflow starting" : "Workflow over";
  const title = counts.total > 0 ? agentsText(counts.total) : none;
  return (
    <section className="sw" data-active={active || undefined} aria-label="Agents at work">
      <button
        type="button"
        className="sw-head"
        aria-expanded={open}
        aria-controls={list}
        onClick={() => setChosen({ active, open: !open })}
      >
        <span className="sw-dot" data-state={headState(entries, active)} aria-hidden="true" />
        <span className="sw-title">{title}</span>
        <span className="sw-counts" role="status">
          {countsText(counts)}
        </span>
        <ChevronDown className="sw-chev" size={13} aria-hidden="true" />
      </button>
      <div className="sw-fold" data-open={open || undefined} id={list} inert={!open}>
        <ul className="sw-list">
          {done.length > 1 ? (
            <li>
              <button type="button" className="sw-row sw-rest" onClick={() => setAll(true)}>
                <span className="sw-dot" data-state="done" aria-hidden="true" />
                {done.length} done
              </button>
            </li>
          ) : null}
          {lines.map((entry) => (
            <li key={entry.item.id} style={{ paddingLeft: Math.min(entry.depth, 3) * 16 }}>
              {entry.type === "subagent" ? (
                <AgentLine item={entry.item} current={entry.item.id === shown} onShow={onShow} />
              ) : (
                <WorkflowLine item={entry.item} current={entry.item.id === shown} onShow={onShow} />
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** Green only when every one of them did its work, a workflow's script included. */
function headState(entries: readonly SwarmEntry[], active: boolean): string {
  if (active) return "running";
  const ended = (status: string) => entries.some((entry) => entry.item.status === status);
  if (ended("failed") || ended("denied")) return "failed";
  return ended("stopped") ? "stopped" : "done";
}

interface LineProps<T> {
  item: T;
  /** It is on show. */
  current: boolean;
  onShow: (id: string) => void;
}

const AgentLine = memo(function AgentLine({ item, current, onShow }: LineProps<SubagentItem>) {
  const state = subagentState(item);
  const name = item.description?.trim() || item.name;
  // The provider repeats the description while there is nothing newer to say.
  const activity = state === "running" && item.activity !== name ? item.activity : undefined;
  return (
    <button
      type="button"
      className="sw-row"
      data-state={state}
      aria-current={current || undefined}
      aria-label={`Show ${name}, ${state}`}
      title={name}
      onClick={() => onShow(item.id)}
    >
      <span className="sw-dot" data-state={state} aria-hidden="true" />
      <span className="sw-name">{name}</span>
      <StateWord state={state} />
      <span className="sw-now">{activity}</span>
      <Figures item={item} running={state === "running"} />
    </button>
  );
});

const WorkflowLine = memo(function WorkflowLine({
  item,
  current,
  onShow,
}: LineProps<WorkflowItem>) {
  const state = item.status;
  return (
    <button
      type="button"
      className="sw-row"
      data-state={state}
      aria-current={current || undefined}
      aria-label={`Show workflow ${item.name}, ${state}`}
      title={item.description ?? item.name}
      onClick={() => onShow(item.id)}
    >
      <span className="sw-dot" data-state={state} aria-hidden="true" />
      <span className="sw-name">{item.name}</span>
      {state === "running" ? null : <StateWord state={state} />}
      <span className="sw-now">{workflowText(item)}</span>
      <Figures item={item} running={state === "running"} />
    </button>
  );
});
