/** Pieces that the swarm panel and a workflow's view share. */
import { useEffect, useState } from "react";
import type { WorkflowAgent } from "./chat";
import { type AgentState, figures } from "./swarm";

/** The time, once a second while `running`. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/** What a dot alone would leave unsaid. A running or finished agent needs no word. */
const WORDS: Partial<Record<AgentState, string>> = {
  waiting: "Waiting",
  failed: "Failed",
  stopped: "Stopped",
  denied: "Denied",
};

export function StateWord({ state }: { state: AgentState }) {
  const word = WORDS[state];
  return word ? <span className="sw-word">{word}</span> : null;
}

/** "3 tools  18.4k tokens  12s", in columns of their own: of each what was reported. */
export function Figures({
  item,
  running,
}: {
  item: Parameters<typeof figures>[0];
  running: boolean;
}) {
  const now = useNow(running && item.started_at_ms != null);
  const { tools, tokens, time } = figures(item, running, now);
  if (!tools && !tokens && !time) return null;
  return (
    <span className="sw-figures">
      {tools ? <span className="sw-tools">{tools}</span> : null}
      {tokens ? <span className="sw-tokens">{tokens}</span> : null}
      {time ? <span className="sw-time">{time}</span> : null}
    </span>
  );
}

/** What the provider told of an agent of a workflow, each cut to a line. */
export function AgentPreviews({ agent }: { agent: WorkflowAgent }) {
  return (
    <dl className="wf-detail">
      <Line what="Task" text={agent.prompt} />
      <Line what="Answer" text={agent.result} />
      <Line what="Error" text={agent.error} />
      <Line what="Model" text={agent.model} />
    </dl>
  );
}

function Line({ what, text }: { what: string; text: string | undefined }) {
  if (!text) return null;
  return (
    <>
      <dt>{what}</dt>
      <dd>{text}</dd>
    </>
  );
}
