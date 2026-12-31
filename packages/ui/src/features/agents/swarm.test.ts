import { describe, expect, it } from "vitest";
import type { ChatItem, SubagentItem, WorkflowAgent, WorkflowItem } from "./chat";
import {
  countsText,
  elapsed,
  figures,
  phaseGroups,
  subagentState,
  swarmOf,
  workflowText,
} from "./swarm";

const user = (id: string): ChatItem => ({ id, at_ms: 0, type: "user", text: "Go" });

const agent = (id: string, more: Partial<SubagentItem> = {}): SubagentItem => ({
  id,
  at_ms: 0,
  type: "subagent",
  name: "Explore",
  description: `Look at ${id}`,
  status: "running",
  started_at_ms: 1000,
  ...more,
});

const worker = (index: number, status: WorkflowAgent["status"], phase?: number): WorkflowAgent => ({
  index,
  label: `w${index}`,
  status,
  ...(phase ? { phase } : {}),
});

const workflow = (more: Partial<WorkflowItem> = {}): WorkflowItem => ({
  id: "wf",
  at_ms: 0,
  type: "workflow",
  name: "audit",
  description: "Audit it",
  status: "running",
  phases: [
    { index: 1, title: "Read" },
    { index: 2, title: "Sum" },
  ],
  agents: [],
  ...more,
});

const ids = (items: ChatItem[]) => swarmOf(items)?.entries.map((entry) => entry.item.id);

describe("swarmOf", () => {
  it("is nothing without agents, and for one the agent waits for", () => {
    expect(swarmOf([user("u")])).toBeNull();
    expect(swarmOf([user("u"), agent("a")])).toBeNull();
    expect(ids([user("u"), agent("a", { background: true })])).toEqual(["a"]);
    expect(ids([user("u"), agent("a"), agent("b")])).toEqual(["a", "b"]);
  });

  it("keeps what is over until the next message, and what still runs after it", () => {
    const over = [
      user("u1"),
      agent("a", { status: "done", background: true }),
      agent("b", { background: true }),
    ];
    expect(ids(over)).toEqual(["a", "b"]);
    expect(ids([...over, user("u2")])).toEqual(["b"]);
    const all = [user("u1"), workflow({ status: "done" })];
    expect(swarmOf(all)?.active).toBe(false);
    expect(swarmOf([...all, user("u2")])).toBeNull();
  });

  it("puts a sub-agent under the one that started it", () => {
    const swarm = swarmOf([
      user("u"),
      agent("a"),
      agent("b"),
      agent("a1", { subagent: "a" }),
      agent("a2", { subagent: "a" }),
      agent("a1x", { subagent: "a1", status: "failed" }),
    ]);
    expect(swarm?.entries.map((entry) => [entry.item.id, entry.depth])).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a1x", 2],
      ["a2", 1],
      ["b", 0],
    ]);
  });

  it("counts each agent of a workflow", () => {
    const agents = [worker(1, "done", 1), worker(2, "running", 1), worker(3, "waiting", 2)];
    const swarm = swarmOf([user("u"), workflow({ agents }), agent("a", { status: "failed" })]);
    expect(swarm?.counts.total).toBe(4);
    expect(swarm && countsText(swarm.counts)).toBe("1 running, 1 waiting, 1 done, 1 failed");
  });
});

describe("one agent", () => {
  it("waits until the provider says it began, or it shows a sign of life", () => {
    const { started_at_ms: _, ...unborn } = agent("a");
    expect(subagentState(unborn)).toBe("waiting");
    expect(subagentState({ ...unborn, tool_uses: 1 })).toBe("running");
    expect(subagentState(agent("a"))).toBe("running");
    expect(subagentState({ ...unborn, status: "stopped" })).toBe("stopped");
  });

  it("shows only what was reported", () => {
    const none = { tools: null, tokens: null, time: null };
    expect(figures({}, true, 9000)).toEqual(none);
    // A workflow says 0 tokens until its first answer.
    expect(figures({ tokens: 0, tool_uses: 1 }, true, 0)).toEqual({ ...none, tools: "1 tool" });
    expect(figures({ tokens: 18_420, tool_uses: 3, duration_ms: 62_000 }, false, 0)).toEqual({
      tools: "3 tools",
      tokens: "18.4k tokens",
      time: "1m 02s",
    });
  });

  it("counts on while it runs and stops at the reported time", () => {
    expect(elapsed({ started_at_ms: 1000, duration_ms: 2000 }, true, 31_000)).toBe("30s");
    expect(elapsed({ started_at_ms: 1000, duration_ms: 2000 }, false, 31_000)).toBe("2s");
    // Stopped, and the provider gave no time: none is made up.
    expect(elapsed({ started_at_ms: 1000 }, false, 31_000)).toBeNull();
    // This clock is behind the daemon's.
    expect(elapsed({ started_at_ms: 9000 }, true, 1000)).toBe("0s");
  });
});

describe("a workflow", () => {
  it("has its phases in order, also those not reached", () => {
    const agents = [worker(1, "done", 1), worker(2, "failed", 1), worker(3, "running")];
    const states = (item: WorkflowItem) =>
      phaseGroups(item).map((group) => [group.phase?.title ?? null, group.state]);
    expect(states(workflow({ agents }))).toEqual([
      ["Read", "failed"],
      ["Sum", "pending"],
      [null, "running"],
    ]);
    expect(states(workflow({ agents: [], status: "stopped" }))).toEqual([
      ["Read", "skipped"],
      ["Sum", "skipped"],
    ]);
  });

  it("says where it is, then how it went", () => {
    const agents = [worker(1, "done", 1), worker(2, "running", 2)];
    expect(workflowText(workflow({ agents }))).toBe("Sum · 1 of 2 finished");
    expect(workflowText(workflow())).toBe("");
    const over = [worker(1, "done", 1), worker(2, "failed", 2)];
    expect(workflowText(workflow({ status: "done", agents: over }))).toBe("1 done, 1 failed");
  });
});
