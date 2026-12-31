import { describe, expect, it } from "vitest";
import type { ChatItem, ToolStatus } from "./chat";
import {
  asTyped,
  inputHistory,
  lastOfAgent,
  menuRoom,
  shellCommand,
  showsThinking,
  turnItems,
  withSpoken,
} from "./composer";

const user = (id: string): ChatItem => ({ id, at_ms: 1, type: "user", text: "Fix it" });
const tool = (id: string, status: ToolStatus): ChatItem => ({
  id,
  at_ms: 1,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target: "npm test",
  status,
  added: null,
  removed: null,
  subagent: null,
});
const subagent = (id: string, status: ToolStatus): ChatItem => ({
  id,
  at_ms: 1,
  type: "subagent",
  name: "Explore",
  description: null,
  status,
});
const permission = (id: string): ChatItem => ({
  id,
  at_ms: 1,
  type: "permission",
  request_id: "r1",
  tool: "Bash",
  kind: "command",
  target: "npm test",
  status: "allowed",
});
const text = (id: string, said: string, streaming: boolean): ChatItem => ({
  id,
  at_ms: 1,
  type: "assistant",
  text: said,
  streaming,
});

describe("turnItems", () => {
  it("is the last message of the user and what follows it", () => {
    const items = [user("a"), tool("b", "done"), user("c"), tool("d", "running")];
    expect(turnItems(items).map((item) => item.id)).toEqual(["c", "d"]);
    expect(turnItems([tool("x", "done")]).map((item) => item.id)).toEqual(["x"]);
    expect(turnItems([])).toEqual([]);
  });
});

describe("showsThinking", () => {
  it("is for an agent that works with nothing on screen to show for it", () => {
    expect(showsThinking([user("a")], "working")).toBe(true);
    expect(showsThinking([user("a"), tool("b", "done")], "working")).toBe(true);
    expect(showsThinking([user("a"), text("b", "", true)], "working")).toBe(true);
    expect(showsThinking([user("a")], "idle")).toBe(false);
    expect(showsThinking([user("a")], "needs")).toBe(false);
    expect(showsThinking([user("a")], undefined)).toBe(false);
  });

  it("is not beside a tool or a sub-agent that runs, wherever it is in the turn", () => {
    // After Allow the last item is the permission, and the tool runs before it.
    expect(showsThinking([user("a"), tool("b", "running"), permission("c")], "working")).toBe(
      false,
    );
    expect(showsThinking([user("a"), subagent("b", "running"), tool("c", "done")], "working")).toBe(
      false,
    );
    expect(showsThinking([user("a"), text("b", "Looking", true)], "working")).toBe(false);
  });

  it("does not mind a tool left running by an earlier turn", () => {
    expect(showsThinking([user("a"), tool("b", "running"), user("c")], "working")).toBe(true);
  });

  it("shows while something is left running in the background: the agent has gone on", () => {
    const behind = (item: ChatItem) => ({ ...item, background: true }) as ChatItem;
    expect(showsThinking([user("u"), behind(tool("t", "running"))], "working")).toBe(true);
    expect(showsThinking([user("u"), behind(subagent("g", "running"))], "working")).toBe(true);
    expect(showsThinking([user("u"), behind(tool("t", "running"))], "idle")).toBe(false);
  });
});

describe("inputHistory", () => {
  const said = (id: string, words: string): ChatItem => ({
    id,
    at_ms: 1,
    type: "user",
    text: words,
  });

  it("is the transcript's messages, then what was sent from here and is not among them", () => {
    const items = [said("a", "One"), tool("b", "done"), said("c", "Two")];
    expect(inputHistory(items, ["Two", "/plan", "Three"])).toEqual([
      "One",
      "Two",
      "/plan",
      "Three",
    ]);
    expect(inputHistory([], [])).toEqual([]);
  });

  it("has the same text twice in a row once", () => {
    expect(inputHistory([said("a", "Again"), said("b", "Again"), said("c", "Other")], [])).toEqual([
      "Again",
      "Other",
    ]);
  });
});

describe("shell commands", () => {
  const shell = (id: string): ChatItem => ({
    id,
    at_ms: 1,
    type: "shell",
    command: "ls",
    cwd: "/w",
    status: "done",
  });

  it("start with a ! and nothing before it", () => {
    expect(shellCommand("!git status ")).toBe("git status");
    expect(shellCommand("!")).toBe("");
    expect(shellCommand(" !git status")).toBeNull();
    expect(shellCommand("wow!")).toBeNull();
    expect(asTyped("!wow")).toBe(" !wow");
    expect(asTyped("wow")).toBe("wow");
  });

  it("are in the history as they are typed, and hide no text that is arriving", () => {
    expect(inputHistory([shell("a")], ["!ls"])).toEqual(["!ls"]);
    expect(lastOfAgent([text("a", "x", true), shell("b"), shell("c")])?.id).toBe("a");
    expect(lastOfAgent([shell("b")])).toBeUndefined();
    expect(showsThinking([text("a", "Looking", true), shell("b")], "working")).toBe(false);
  });
});

describe("menuRoom", () => {
  it("is the room above the bar less the gaps, and never less than a couple of rows", () => {
    expect(menuRoom(300.6)).toBe(284);
    expect(menuRoom(40)).toBe(72);
    expect(menuRoom(0)).toBe(72);
  });
});

describe("dictated words in the text bar", () => {
  it("go in at the caret, apart from the words around them", () => {
    expect(withSpoken("", 0, 0, "hello")).toEqual({ text: "hello", caret: 5 });
    expect(withSpoken("fix it", 3, 3, "please")).toEqual({ text: "fix please it", caret: 10 });
    expect(withSpoken("fix it", 6, 6, "now")).toEqual({ text: "fix it now", caret: 10 });
  });
  it("take the place of what is selected", () => {
    expect(withSpoken("fix this now", 4, 8, "that")).toEqual({ text: "fix that now", caret: 8 });
  });
});
