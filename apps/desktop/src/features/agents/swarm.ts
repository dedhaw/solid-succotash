/**
 * The swarm of a chat: the sub-agents and workflows its agent has at work,
 * read out of the transcript. Pure functions, no React.
 *
 * Every number is one the provider reported. What it did not report is not
 * shown, and nothing is worked out from what is missing.
 */
import type { ChatItem, SubagentItem, WorkflowAgent, WorkflowItem, WorkflowPhase } from "./chat";
import { formatRun } from "./tools";
import { formatTokens } from "./usage";

/** How one agent is doing. `denied`: it was not allowed to run. */
export type AgentState = WorkflowAgent["status"] | "denied";

/** One line of the swarm: a sub-agent with those it started, or a workflow. */
export type SwarmEntry =
  | { type: "subagent"; item: SubagentItem; depth: number }
  | { type: "workflow"; item: WorkflowItem; depth: 0 };

export interface SwarmCounts {
  total: number;
  running: number;
  waiting: number;
  done: number;
  failed: number;
  stopped: number;
  denied: number;
}

export interface Swarm {
  entries: SwarmEntry[];
  /** Agents, not lines: each agent of a workflow is one. */
  counts: SwarmCounts;
  /** Something of it still runs, or waits to. */
  active: boolean;
}

/** One that has not begun is waiting: the provider has not said that it started. */
export function subagentState(item: SubagentItem): AgentState {
  if (item.status !== "running") return item.status;
  // An older daemon has no `started_at_ms`; anything it did is as good a sign.
  const begun =
    item.started_at_ms != null || item.activity || item.tool_uses != null || item.tokens != null;
  return begun ? "running" : "waiting";
}

/**
 * What the agent has at work: whatever still runs, and what else it started
 * since the reader's last message, so what is over stays in sight until the
 * next one. Null when a single sub-agent the agent waits for is all there is:
 * its row in the transcript says it already.
 */
export function swarmOf(items: readonly ChatItem[]): Swarm | null {
  let from = items.length - 1;
  while (from >= 0 && items[from]?.type !== "user") from -= 1;
  const entries: SwarmEntry[] = [];
  const depths = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    if (item.type !== "subagent" && item.type !== "workflow") continue;
    const parent = item.type === "subagent" && item.subagent ? depths.get(item.subagent) : null;
    if (index < from && item.status !== "running" && parent == null) continue;
    if (item.type === "workflow") {
      entries.push({ type: "workflow", item, depth: 0 });
      continue;
    }
    const depth = parent == null ? 0 : parent + 1;
    depths.set(item.id, depth);
    const entry: SwarmEntry = { type: "subagent", item, depth };
    if (depth === 0) entries.push(entry);
    // Under the one that started it, after those it already has.
    else entries.splice(endOfBranch(entries, item.subagent as string), 0, entry);
  }
  const only = entries.length === 1 ? entries[0] : undefined;
  if (entries.length === 0) return null;
  if (only?.type === "subagent" && !only.item.background) return null;
  const counts = countAgents(entries);
  const active = entries.some((entry) => entry.item.status === "running");
  return { entries, counts, active };
}

function endOfBranch(entries: SwarmEntry[], parent: string): number {
  const at = entries.findIndex((entry) => entry.item.id === parent);
  const depth = entries[at]?.depth ?? 0;
  let end = at + 1;
  while (end < entries.length && (entries[end] as SwarmEntry).depth > depth) end += 1;
  return end;
}

export function emptyCounts(): SwarmCounts {
  return { total: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 0, denied: 0 };
}

export function countAgents(entries: readonly SwarmEntry[]): SwarmCounts {
  const counts = emptyCounts();
  const add = (state: AgentState) => {
    counts.total += 1;
    counts[state] += 1;
  };
  for (const { type, item } of entries) {
    if (type === "subagent") add(subagentState(item));
    else for (const agent of item.agents) add(agent.status);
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

/** "6 agents". A workflow that has started none yet has none to count. */
export function agentsText(total: number): string {
  return `${total} ${total === 1 ? "agent" : "agents"}`;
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
  const counts = countAgents([{ type: "workflow", item, depth: 0 }]);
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

/** What an agent of a workflow is called. */
export function agentName(agent: WorkflowAgent): string {
  return agent.label ?? `Agent ${agent.index}`;
}
