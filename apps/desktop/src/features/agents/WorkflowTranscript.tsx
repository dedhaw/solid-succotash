/**
 * What one agent of a workflow said and did, in place of the workflow's view.
 * It comes from files that the provider does not promise to keep
 * (docs/features/agents.md): when there is nothing to read this says why, and
 * shows the previews that the workflow's view has too.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatItem, WorkflowAgent, WorkflowItem, WorkflowTranscript } from "./chat";
import { fetchWorkflowAgent } from "./chat";
import { SubHead } from "./SubHead";
import { AgentPreviews } from "./SwarmParts";
import { agentName } from "./swarm";
import { Transcript } from "./Transcript";

/** At most one request in this time, however often the agent's entry changes. */
const EVERY_MS = 1500;
/** Nothing new comes after an agent's end: how long to wait before the one more request then. */
const ONCE_MORE_MS = 3000;

interface Told {
  transcript: WorkflowTranscript | null;
  error: string | null;
}

/**
 * The transcript, asked for again whenever something is new about the agent.
 * After its end nothing is, so when the answer then failed, or may have come
 * before the last lines were written, it is asked for once more.
 */
export function useWorkflowAgent(chatId: string, itemId: string, agent: WorkflowAgent): Told {
  const [told, setTold] = useState<Told>({ transcript: null, error: null });
  const { index, id, status, tool, activity, tool_uses, tokens } = agent;
  const stamp = [id, status, tool, activity, tool_uses, tokens].join("\n");
  const asked = useRef({ at: 0, count: 0, shown: 0 });
  const mounted = useRef(true);
  const over = status !== "running" && status !== "waiting";
  /** The agent was seen at work here, so its last lines may be on their way. */
  const seen = useRef(!over);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stamp` says that something is new
  useEffect(() => {
    const now = asked.current;
    if (!over) seen.current = true;
    let again = over;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const ask = (wait: number) => {
      timer = setTimeout(() => {
        now.at = Date.now();
        now.count += 1;
        const mine = now.count;
        // An answer that comes after a newer one is old news.
        const show = (next: (was: Told) => Told, incomplete: boolean) => {
          if (!mounted.current || mine < now.shown) return;
          now.shown = mine;
          setTold(next);
          if (gone || !again || !incomplete) return;
          again = false;
          ask(ONCE_MORE_MS);
        };
        fetchWorkflowAgent(chatId, itemId, index).then(
          (transcript) =>
            show(
              () => ({ transcript, error: null }),
              seen.current || transcript.missing === "no_file",
            ),
          (error: unknown) =>
            show(
              (was) => ({ ...was, error: error instanceof Error ? error.message : String(error) }),
              true,
            ),
        );
      }, wait);
    };
    ask(Math.max(0, now.at + EVERY_MS - Date.now()));
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [chatId, itemId, index, stamp]);
  return told;
}

/** Why there is nothing to show, for the person. */
export function missingText(
  why: NonNullable<WorkflowTranscript["missing"]>,
  running: boolean,
  harness: string,
): string {
  if (why === "no_file") return running ? "Nothing written yet." : "Its transcript is not there.";
  if (why === "not_understood")
    return `This version of ${harness} writes transcripts in a way the app cannot read.`;
  return `${harness} did not say where its transcript is.`;
}

/** Its items, and how it ended. */
export function withEnd(items: ChatItem[], agent: WorkflowAgent): ChatItem[] {
  const base = { id: "end", at_ms: 0 };
  switch (agent.status) {
    case "done":
      return [
        ...items,
        {
          ...base,
          type: "result",
          ok: true,
          interrupted: false,
          error: null,
          duration_ms: agent.duration_ms ?? null,
        },
      ];
    case "failed":
      return [...items, { ...base, type: "error", message: agent.error ?? "It failed." }];
    case "stopped":
      return [...items, { ...base, type: "error", message: "It did not finish." }];
    default:
      return items;
  }
}

/** It asks for nothing here: there is no request to answer. */
const noAnswer = () => {};

export function WorkflowAgentView({
  chatId,
  flow,
  agent,
  harness,
  root,
  visible,
  paneId,
  onBack,
}: {
  chatId: string;
  flow: WorkflowItem;
  agent: WorkflowAgent;
  harness: string;
  root: string | null;
  visible: boolean;
  paneId?: string | undefined;
  onBack: () => void;
}) {
  const { transcript, error } = useWorkflowAgent(chatId, flow.id, agent);
  const running = agent.status === "running";
  const name = agentName(agent);
  const said = transcript?.items;
  const items = useMemo(() => (said?.length ? withEnd(said, agent) : []), [said, agent]);
  const last = said?.at(-1);
  const busy = last?.type === "tool" && last.status === "running";
  const missing = transcript?.missing;
  return (
    <Transcript
      {...(paneId === undefined ? {} : { paneId })}
      label={`${name}, agent of ${flow.name}`}
      head={
        <>
          <SubHead
            item={{
              name,
              status: agent.status === "waiting" ? "running" : agent.status,
              what: agent.model ?? null,
            }}
            back={flow.name}
            onBack={onBack}
          />
          {transcript?.truncated ? <p className="wf-none">What came before is not shown</p> : null}
          {missing ? (
            <>
              <p className="wf-none" role="status">
                {missingText(missing, running, harness)}
              </p>
              <AgentPreviews agent={agent} />
            </>
          ) : null}
        </>
      }
      items={items}
      loaded={transcript !== null}
      loading={transcript === null && error === null}
      pending={null}
      thinking={running && items.length > 0 && !busy}
      error={error}
      harness={harness}
      visible={visible}
      sent={0}
      entering
      root={root}
      onAnswer={noAnswer}
    />
  );
}
