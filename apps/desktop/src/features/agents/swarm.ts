/**
 * How the agents a chat's agent has at work are doing, read out of the
 * transcript. Pure functions, no React.
 *
 * Every number is one the provider reported. What it did not report is not
 * shown, and nothing is worked out from what is missing.
 */
import type { SubagentItem, WorkflowAgent, WorkflowItem, WorkflowPhase } from "./chat";
import { formatRun } from "./tools";
import { formatTokens } from "./usage";

/** How one agent is doing. `denied`: it was not allowed to run. */
export type AgentState = WorkflowAgent["status"] | "denied";

export interface SwarmCounts {
  total: number;
  running: number;
  waiting: number;
  done: number;
  failed: number;
  stopped: number;
  denied: number;
}

export function emptyCounts(): SwarmCounts {
  return { total: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 0, denied: 0 };
}

/** How many of these agents are in each state. */
export function countAgents(agents: readonly WorkflowAgent[]): SwarmCounts {
  const counts = emptyCounts();
  for (const { status } of agents) {
    counts.total += 1;
    counts[status] += 1;
  }
  return counts;
}

/** The order in which counts are told: what goes on, then how the others ended. */
const ORDER = ["running", "waiting", "done", "failed", "stopped", "denied"] as const;

/** "2 running, 1 waiting, 3 done": of each what there is. */
export function countsText(counts: SwarmCounts): string {
  return ORDER.filter((state) => counts[state] > 0)
    .map((state) => `${counts[state]} ${state}`)
    .join(", ");
}

type Timed = Pick<SubagentItem, "started_at_ms" | "duration_ms">;

/**
 * How long it has run. Once it is over, what the provider reported. While it
 * runs, the time since the provider said it began: its own count comes only
 * now and then. Null when neither is known.
 */
export function elapsed(item: Timed, running: boolean, now: number): string | null {
  const reported = item.duration_ms ?? null;
  const since = running && item.started_at_ms != null ? now - item.started_at_ms : null;
  if (reported === null && since === null) return null;
  return formatRun(Math.max(reported ?? 0, since ?? 0));
}

/** "3 tools", "18.4k tokens", "12s": what is known, in that order. */
export function figures(
  item: Timed & Pick<SubagentItem, "tool_uses" | "tokens">,
  running: boolean,
  now: number,
): { tools: string | null; tokens: string | null; time: string | null } {
  return {
    tools:
      item.tool_uses == null
        ? null
        : `${item.tool_uses} ${item.tool_uses === 1 ? "tool" : "tools"}`,
    // Reported as 0 until the first answer has come: nothing to say yet.
    tokens: item.tokens ? `${formatTokens(item.tokens)} tokens` : null,
    time: elapsed(item, running, now),
  };
}

export interface PhaseGroup {
  /** Null: agents that belong to no phase. */
  phase: WorkflowPhase | null;
  agents: WorkflowAgent[];
  counts: SwarmCounts;
  /** `pending`: nothing of it has started. Once the workflow is over, `skipped`. */
  state: "pending" | "skipped" | "running" | "done" | "failed" | "stopped";
}

/** A workflow's agents by phase, in the order the script names the phases. */
export function phaseGroups(item: WorkflowItem): PhaseGroup[] {
  const groups = new Map<number | null, PhaseGroup>();
  const group = (key: number | null, phase: WorkflowPhase | null) => {
    let found = groups.get(key);
    if (!found) {
      found = { phase, agents: [], counts: emptyCounts(), state: "pending" };
      groups.set(key, found);
    }
    return found;
  };
  for (const phase of item.phases) group(phase.index, phase);
  for (const agent of item.agents) {
    const known = agent.phase !== undefined && groups.has(agent.phase) ? agent.phase : null;
    const { agents, counts } = group(known, null);
    agents.push(agent);
    counts.total += 1;
    counts[agent.status] += 1;
  }
  const over = item.status !== "running";
  for (const each of groups.values()) each.state = phaseState(each.counts, over);
  return [...groups.values()];
}

function phaseState(counts: SwarmCounts, over: boolean): PhaseGroup["state"] {
  if (counts.total === 0) return over ? "skipped" : "pending";
  if (counts.running + counts.waiting > 0) return "running";
  if (counts.failed > 0) return "failed";
  return counts.stopped > 0 ? "stopped" : "done";
}

/** "Sum · 2 of 3 done": where a workflow is. */
export function workflowText(item: WorkflowItem): string {
  const now = phaseGroups(item)
    .filter((group) => group.state === "running" && group.phase)
    .map((group) => group.phase?.title)
    .join(", ");
  const counts = countAgents(item.agents);
  const finished = counts.total - counts.running - counts.waiting;
  const parts = [
    item.status === "running" ? now : "",
    counts.total === 0
      ? ""
      : item.status === "running"
        ? `${finished} of ${counts.total} finished`
        : countsText(counts),
  ];
  return parts.filter(Boolean).join(" · ");
}
