import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowAgent, WorkflowItem, WorkflowTranscript } from "./chat";
import { WorkflowView } from "./Workflow";
import { missingText, withEnd } from "./WorkflowTranscript";

const api = vi.fn();
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: (...args: unknown[]) => api(...args),
}));

const agent = (more: Partial<WorkflowAgent> = {}): WorkflowAgent => ({
  index: 1,
  id: "a1",
  label: "read:a",
  phase: 1,
  status: "running",
  prompt: "Read a.txt",
  tool_uses: 1,
  ...more,
});
const flow = (one: WorkflowAgent): WorkflowItem => ({
  id: "i 7",
  at_ms: 0,
  type: "workflow",
  name: "audit",
  description: null,
  status: "running",
  phases: [{ index: 1, title: "Read" }],
  agents: [one],
});
const view = (one: WorkflowAgent) => (
  <WorkflowView item={flow(one)} chatId="c1" harness="Claude Code" root={null} visible />
);
const said = (text: string): WorkflowTranscript => ({
  items: [{ id: "w0", at_ms: 0, type: "assistant", text, streaming: false }],
});

/** Lets `ms` pass, and what was asked for arrive. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  api.mockReset();
});
afterEach(() => vi.useRealTimers());

function open(one = agent()) {
  const shown = render(view(one));
  fireEvent.click(screen.getByRole("button", { name: `read:a, ${one.status}` }));
  fireEvent.click(screen.getByRole("button", { name: "Open transcript" }));
  return shown;
}

describe("an agent's transcript", () => {
  it("opens from its card, and goes back to the workflow", async () => {
    api.mockResolvedValue(said("I read it"));
    open();
    await pass(0);
    expect(api).toHaveBeenCalledWith("/api/agents/chats/c1/workflows/i%207/agents/1");
    expect(screen.getByRole("log", { name: "read:a, agent of audit" })).toHaveTextContent(
      "I read it",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to audit" }));
    expect(screen.queryByRole("log")).toBeNull();
    // Its card is as it was left.
    expect(screen.getByRole("button", { name: "Open transcript" })).toBeInTheDocument();
  });

  it("is asked for again when the agent moves on, not more often than it should", async () => {
    api.mockResolvedValue(said("one"));
    const { rerender } = open();
    await pass(0);
    expect(api).toHaveBeenCalledTimes(1);
    // A slow answer must not be lost to the changes that come meanwhile.
    let answer = (_: WorkflowTranscript) => {};
    api.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    for (let uses = 2; uses < 12; uses += 1) {
      rerender(view(agent({ tool_uses: uses })));
      await pass(200);
    }
    expect(api).toHaveBeenCalledTimes(2);
    answer(said("two"));
    await pass(0);
    expect(screen.getByRole("log")).toHaveTextContent("two");
    api.mockResolvedValue(said("three"));
    rerender(view(agent({ status: "done", tool_uses: 11 })));
    await pass(1500);
    expect(screen.getByRole("log")).toHaveTextContent("three");
    // Its last lines may have come after that answer: once more, and no more.
    const calls = api.mock.calls.length;
    api.mockResolvedValue(said("and the last line"));
    await pass(60_000);
    expect(api).toHaveBeenCalledTimes(calls + 1);
    expect(screen.getByRole("log")).toHaveTextContent("and the last line");
  });

  it.each([
    ["failed", () => Promise.reject(new Error("no connection"))],
    ["found no file", () => Promise.resolve({ items: [], missing: "no_file" as const })],
  ])("is asked for once more when an agent that is over %s", async (_, first) => {
    api.mockImplementationOnce(first).mockResolvedValue(said("there it is"));
    open(agent({ status: "done" }));
    await pass(0);
    expect(api).toHaveBeenCalledTimes(1);
    await pass(3000);
    expect(screen.getByRole("log")).toHaveTextContent("there it is");
    await pass(60_000);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("is asked for once when it was over long before", async () => {
    api.mockResolvedValue(said("all of it"));
    open(agent({ status: "done" }));
    await pass(60_000);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("gives up after one more, and asks nothing once it is closed", async () => {
    api.mockRejectedValue(new Error("no connection"));
    const { unmount } = open(agent({ status: "failed" }));
    await pass(60_000);
    expect(api).toHaveBeenCalledTimes(2);
    unmount();
    open(agent({ status: "failed" }));
    await pass(0);
    fireEvent.click(screen.getByRole("button", { name: "Back to audit" }));
    await pass(60_000);
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("says why there is none, and keeps the previews", async () => {
    api.mockResolvedValue({ items: [], missing: "not_understood" });
    open(agent({ status: "done", result: "It is fine" }));
    await pass(0);
    const log = screen.getByRole("log");
    expect(log).toHaveTextContent("This version of Claude Code writes transcripts in a way");
    expect(log).toHaveTextContent("AnswerIt is fine");
  });

  it("says that it could not be asked for, and keeps what it has", async () => {
    api.mockResolvedValue(said("one"));
    const { rerender } = open();
    await pass(0);
    api.mockRejectedValue(new Error("no connection"));
    rerender(view(agent({ tool_uses: 2 })));
    await pass(1500);
    expect(screen.getByRole("log")).toHaveTextContent("one");
    expect(screen.getByText("no connection")).toBeInTheDocument();
  });

  it("is not offered for an agent without an id, or one that waits", () => {
    const { id: _, ...nameless } = agent();
    const { unmount } = render(view(nameless));
    fireEvent.click(screen.getByRole("button", { name: "read:a, running" }));
    expect(screen.queryByRole("button", { name: "Open transcript" })).toBeNull();
    unmount();
    render(view(agent({ status: "waiting" })));
    fireEvent.click(screen.getByRole("button", { name: "read:a, waiting" }));
    expect(screen.queryByRole("button", { name: "Open transcript" })).toBeNull();
  });
});

describe("its end", () => {
  it("is told from its state", () => {
    const end = (one: Partial<WorkflowAgent>) => withEnd([], agent(one))[0];
    expect(end({})).toBeUndefined();
    expect(end({ status: "done" })).toMatchObject({ type: "result", duration_ms: null });
    expect(end({ status: "failed", error: "boom" })).toMatchObject({ message: "boom" });
    expect(end({ status: "stopped" })).toMatchObject({ message: "It did not finish." });
  });

  it("changes what a missing file means", () => {
    expect(missingText("no_file", true, "X")).toBe("Nothing written yet.");
    expect(missingText("no_file", false, "X")).toBe("Its transcript is not there.");
    expect(missingText("not_recorded", false, "X")).toMatch("X did not say");
  });
});
