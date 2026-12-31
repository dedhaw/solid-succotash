import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, SubagentItem, WorkflowItem } from "./chat";
import { SwarmPanel } from "./SwarmPanel";
import { useSubagentView } from "./subagent";

const agent = (id: string, more: Partial<SubagentItem> = {}): SubagentItem => ({
  id,
  at_ms: 0,
  type: "subagent",
  name: "Explore",
  description: `Look at ${id}`,
  status: "running",
  started_at_ms: Date.now(),
  ...more,
});

const flow = (more: Partial<WorkflowItem> = {}): WorkflowItem => ({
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
  agents: [
    {
      index: 1,
      label: "read:a",
      phase: 1,
      status: "running",
      tool: "Read",
      activity: "a.txt",
      prompt: "Read a.txt",
      tool_uses: 2,
    },
    { index: 2, label: "read:b", phase: 1, status: "waiting" },
  ],
  ...more,
});

const panel = (items: ChatItem[]) => <SwarmPanel chatId="c1" items={items} />;
const head = () => screen.getByRole("button", { name: /^\d+ agents?/ });

beforeEach(() => {
  vi.useFakeTimers();
  useSubagentView.setState({ open: {} });
});
afterEach(() => vi.useRealTimers());

describe("SwarmPanel", () => {
  it("lists who is at work with what they do, and nothing that was not reported", () => {
    const { started_at_ms: _, ...unborn } = agent("b");
    const busy = agent("a", { activity: "Running tests", tool_uses: 3, tokens: 18_400 });
    render(panel([busy, unborn]));
    const a = screen.getByRole("button", { name: "Show Look at a, running" });
    expect(a).toHaveTextContent("Running tests");
    expect(a).toHaveTextContent("3 tools18.4k tokens0s");
    const b = screen.getByRole("button", { name: "Show Look at b, waiting" });
    expect(b.textContent).toBe("Look at bWaiting");
    expect(screen.getByRole("status")).toHaveTextContent("1 running, 1 waiting");
  });

  it("counts the seconds while one runs", () => {
    render(panel([agent("a", { background: true })]));
    act(() => void vi.advanceTimersByTime(12_000));
    expect(screen.getByRole("button", { name: /Look at a/ })).toHaveTextContent("12s");
  });

  it("folds to one line once all is over, and opens again on a click", () => {
    const { rerender } = render(panel([agent("a"), agent("b")]));
    expect(head()).toHaveAttribute("aria-expanded", "true");
    const over = [agent("a", { status: "done" }), agent("b", { status: "failed" })];
    rerender(panel(over));
    expect(head()).toHaveAttribute("aria-expanded", "false");
    expect(head()).toHaveTextContent("2 agents1 done, 1 failed");
    fireEvent.click(head());
    expect(head()).toHaveAttribute("aria-expanded", "true");
    // The next message takes it away.
    rerender(panel([...over, { id: "u", at_ms: 0, type: "user", text: "Thanks" }]));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("looks done only when all of it is", () => {
    const dot = () => head().querySelector(".sw-dot");
    const { rerender } = render(panel([agent("a", { status: "done", background: true })]));
    expect(dot()).toHaveAttribute("data-state", "done");
    rerender(panel([agent("a", { status: "done" }), agent("b", { status: "stopped" })]));
    expect(dot()).toHaveAttribute("data-state", "stopped");
    // Its script broke, though none of its agents failed.
    const agents = [{ index: 1, label: "one", status: "done" as const }];
    rerender(panel([flow({ status: "failed", agents })]));
    expect(dot()).toHaveAttribute("data-state", "failed");
    rerender(panel([flow({ status: "failed", agents: [] })]));
    expect(screen.getByRole("button", { name: /^Workflow over/ })).toBeInTheDocument();
  });

  it("shows one on a click, and the chat again on the next", () => {
    render(panel([agent("a"), flow()]));
    fireEvent.click(screen.getByRole("button", { name: "Show workflow audit, running" }));
    expect(useSubagentView.getState().open.c1).toBe("wf");
    const line = screen.getByRole("button", { name: "Show workflow audit, running" });
    expect(line).toHaveAttribute("aria-current", "true");
    expect(line).toHaveTextContent("Read · 0 of 2 finished");
    fireEvent.click(line);
    expect(useSubagentView.getState().open.c1).toBeUndefined();
  });

  it("folds those that are done when there are many", () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      agent(`n${index}`, { status: index < 5 ? "done" : "running" }),
    );
    render(panel(many));
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(within(list).getByRole("button", { name: "5 done" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  });
});
