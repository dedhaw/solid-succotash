import { beforeEach, describe, expect, it } from "vitest";
import type { ChatItem } from "./chat";
import { closeSubagent, mainItems, showSubagent, subagentView, useSubagentView } from "./subagent";

const tool = (id: string, target: string, subagent: string | null): ChatItem => ({
  id,
  at_ms: 0,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target,
  status: "done",
  added: null,
  removed: null,
  subagent,
});

const text = (id: string, said: string, subagent?: string): ChatItem => ({
  id,
  at_ms: 0,
  type: "assistant",
  text: said,
  streaming: false,
  ...(subagent ? { subagent } : {}),
});

const agent = (
  id: string,
  more: Partial<Extract<ChatItem, { type: "subagent" }>> = {},
): ChatItem => ({
  id,
  at_ms: 0,
  type: "subagent",
  name: "Explore",
  description: "Find the callers",
  prompt: "Find every caller of redirect()",
  status: "running",
  ...more,
});

const ITEMS: ChatItem[] = [
  { id: "u", at_ms: 0, type: "user", text: "Fix it" },
  text("m1", "I will look."),
  agent("g"),
  agent("h", { name: "test-runner", prompt: null }),
  text("s1", "Searching the tree.", "g"),
  tool("t1", "rg redirect", "g"),
  {
    id: "p1",
    at_ms: 0,
    type: "permission",
    request_id: "r1",
    tool: "Bash",
    kind: "command",
    target: "rg redirect",
    status: "allowed",
  },
  tool("t2", "npm test", "h"),
  tool("t3", "git status", null),
  text("s2", "Three callers.", "g"),
  text("m2", "Done."),
];

describe("mainItems", () => {
  it("leaves out what sub-agents said, and nothing else", () => {
    expect(mainItems(ITEMS).map((item) => item.id)).toEqual([
      "u",
      "m1",
      "g",
      "h",
      "t1",
      "p1",
      "t2",
      "t3",
      "m2",
    ]);
  });

  it("is the same list when no sub-agent said anything", () => {
    const plain = ITEMS.filter((item) => item.type !== "assistant");
    expect(mainItems(plain)).toBe(plain);
  });
});

describe("subagentView", () => {
  it("is the sub-agent's task, then its words, calls and requests in order", () => {
    const view = subagentView(ITEMS, "g");
    expect(view?.agent.id).toBe("g");
    expect(view?.items.map((item) => item.id)).toEqual(["g:task", "s1", "t1", "p1", "s2"]);
    expect(view?.items[0]).toMatchObject({ type: "user", text: "Find every caller of redirect()" });
    // Its calls are plain rows in its own view.
    expect(view?.items[2]).toMatchObject({ type: "tool", subagent: null });
  });

  it("has the request of its own call only, however far before it the call is", () => {
    const asks = (id: string, target: string): ChatItem => ({
      id,
      at_ms: 0,
      type: "permission",
      request_id: id,
      tool: "Bash",
      kind: "command",
      target,
      status: "allowed",
    });
    const items = [
      agent("g"),
      agent("h"),
      tool("t1", "npm test", "g"),
      tool("t2", "npm i", "h"),
      text("s1", "Waiting."),
      asks("p1", "npm test"),
      asks("p2", "npm i"),
      asks("p3", "no such call"),
    ];
    const requests = (id: string) =>
      subagentView(items, id)
        ?.items.filter((item) => item.type === "permission")
        .map((item) => item.id);
    expect(requests("g")).toEqual(["p1"]);
    expect(requests("h")).toEqual(["p2"]);
    // Codex names the call: what the card says is not what the row says.
    items.push({ ...asks("p4", "/bin/zsh -lc 'npm i'"), calls: ["t2"] } as ChatItem);
    expect(requests("h")).toEqual(["p2", "p4"]);
    expect(requests("g")).toEqual(["p1"]);
  });

  it("has the sub-agents it started, each with its calls under it", () => {
    const items: ChatItem[] = [
      agent("g"),
      agent("inner", { subagent: "g" }),
      tool("t1", "rg redirect", "inner"),
      text("s1", "Inner words.", "inner"),
      agent("other"),
      tool("t2", "npm test", "other"),
    ];
    const view = subagentView(items, "g");
    expect(view?.items.map((item) => item.id)).toEqual(["g:task", "inner", "t1"]);
    expect(view?.items[1]).not.toHaveProperty("subagent");
    expect(view?.items[2]).toBe(items[2]);
    // The same objects the next time, so their rows are not drawn again.
    expect(subagentView(items, "g")?.items[1]).toBe(view?.items[1]);
  });

  it("falls back on the short description for the task", () => {
    expect(subagentView(ITEMS, "h")?.items[0]).toMatchObject({ text: "Find the callers" });
  });

  it("says how it ended", () => {
    const ended = (status: "done" | "failed" | "denied") =>
      subagentView([agent("g", { status })], "g")?.items.at(-1);
    expect(ended("done")).toMatchObject({ type: "result", ok: true });
    expect(ended("failed")).toMatchObject({ type: "error", message: "It did not finish." });
    expect(ended("denied")).toMatchObject({ type: "error", message: "It was not allowed to run." });
  });

  it("is null for an item that is gone or is not a sub-agent", () => {
    expect(subagentView(ITEMS, "nope")).toBeNull();
    expect(subagentView(ITEMS, "t1")).toBeNull();
  });
});

describe("the sub-agent on show", () => {
  beforeEach(() => useSubagentView.setState({ open: {} }));

  it("is kept by chat", () => {
    showSubagent("c1", "g");
    showSubagent("c2", "h");
    // Shown already: nothing changes, so nothing is drawn again.
    const shown = useSubagentView.getState();
    showSubagent("c2", "h");
    expect(useSubagentView.getState()).toBe(shown);
    expect(useSubagentView.getState().open).toEqual({ c1: "g", c2: "h" });
    closeSubagent("c1");
    expect(useSubagentView.getState().open).toEqual({ c2: "h" });
    const before = useSubagentView.getState();
    closeSubagent("c1");
    expect(useSubagentView.getState()).toBe(before);
  });
});
