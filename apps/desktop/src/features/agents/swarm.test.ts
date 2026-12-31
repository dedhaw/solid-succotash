import { describe, expect, it } from "vitest";
import type { WorkflowAgent, WorkflowItem } from "./chat";
import { countAgents, countsText, elapsed, figures, phaseGroups, workflowText } from "./swarm";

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

describe("one agent", () => {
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
  it("tells its agents apart by state", () => {
    const agents = [worker(1, "done"), worker(2, "running"), worker(3, "waiting")];
    expect(countsText(countAgents(agents))).toBe("1 running, 1 waiting, 1 done");
  });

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
