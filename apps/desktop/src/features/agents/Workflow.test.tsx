import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import sheet from "./agent.css?raw";
import type { WorkflowItem } from "./chat";
import { useTrayExclusion } from "./useTrayExclusion";
import { WorkflowRow, WorkflowView } from "./Workflow";

vi.mock("./useTrayExclusion", () => ({ useTrayExclusion: vi.fn() }));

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

describe("WorkflowRow", () => {
  it("says where it is, and shows the workflow on a click", () => {
    const onAgent = vi.fn();
    render(<WorkflowRow item={flow()} fresh={false} onAgent={onAgent} />);
    const row = screen.getByRole("button");
    expect(row).toHaveTextContent("audit");
    expect(row).toHaveTextContent("Read · 0 of 2 finished");
    fireEvent.click(row);
    expect(onAgent).toHaveBeenCalledWith("wf");
  });

  it("lets the note give way before the name", () => {
    render(<WorkflowRow item={flow()} fresh={false} />);
    expect(screen.getByText("Read · 0 of 2 finished")).toHaveClass("ag-flow-note");
    expect(sheet).toMatch(/\.ag-flow-note \{\s*flex-shrink: 1000;/);
  });
});

const place = { chatId: "c", harness: "Claude Code", root: null, visible: true };

describe("WorkflowView", () => {
  it("shows each phase with its agents, and an agent's task on a click", () => {
    render(<WorkflowView {...place} item={flow()} />);
    const read = screen.getByRole("region", { name: "Read" });
    expect(read).toHaveTextContent("1 running, 1 waiting");
    expect(screen.getByRole("region", { name: "Sum" })).toHaveTextContent("Not started");
    const card = within(read).getByRole("button", { name: "read:a, running" });
    expect(card).toHaveTextContent("Read a.txt2 tools");
    fireEvent.click(card);
    expect(within(read).getByText("Task").nextSibling).toHaveTextContent("Read a.txt");
  });

  it("keeps clear of the Environment tray, as the chat does", () => {
    render(<WorkflowView {...place} item={flow()} />);
    const scroller = vi.mocked(useTrayExclusion).mock.lastCall?.[0].current;
    expect(scroller).toContainElement(screen.getByRole("region", { name: "Read" }));
  });

  it("says why it failed", () => {
    render(<WorkflowView {...place} item={flow({ status: "failed", error: "script broke" })} />);
    expect(screen.getByRole("alert")).toHaveTextContent("script broke");
    expect(screen.getByRole("region", { name: "Sum" })).toHaveTextContent("Not reached");
  });
});
